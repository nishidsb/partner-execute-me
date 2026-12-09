/**
 * 0.79.0 家具系统（0.75.8 v2 改）——主人 11-17 真机拍板：「床看着也维和，删了吧；
 * 沙发小了一点，跟当前角色的大小不匹配」。
 * → 床下线（打盹/真睡迁沙发），沙发按角色真实身高重定尺寸（真人比例，不再拍估值）。
 *
 * 资产 = 莱莎2 本体提取的 3D 模型（assets/furn3d/，与角色同源美术）。
 * furniture.js 是纯函数模块（不 require electron）→ 数学直接测；
 * pet.js / petBridge.js 依赖 electron，按项目惯例做源码级断言 + 可裸跑函数的真值断言。
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const furniture = require('../src/main/companion/furniture')
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')

/* ---- 布局数学 ---- */

const fakeDisplay = (x, y, w, h, id) => ({
  id: id || 'd-' + x + ',' + y,
  bounds: { x, y, width: w, height: h },
  workArea: { x, y, width: w, height: h }
})

test('layoutFor：右下角锚定——沙发独占（0.79.0 床下线），底边贴地，尺寸按真人比例', () => {
  const d = fakeDisplay(0, 0, 1920, 1040)
  const items = furniture.layoutFor(d, 1)
  assert.equal(items.length, 1, '一件家具：沙发（床已下线）')
  const sofa = items[0]
  const floorY = 1040
  assert.equal(sofa.kind, 'sofa', 'kind=sofa')
  assert.equal(sofa.y + sofa.h, floorY, '沙发底边贴地')
  assert.equal(sofa.x + sofa.w, 1920 - Math.round(30 * 1), '沙发右缘距工作区右缘 30*scale（右下角锚定，原床的位置）')
  assert.equal(sofa.spotX, Math.round(sofa.x + sofa.w / 2), '沙发的 spotX=水平中点')
  assert.equal(sofa.seatTop, floorY - Math.round(furniture.KINDS.sofa.seatH), '沙发座位面=地面-座高')
  // 真人比例（身高 520@scale1）：宽≈1.06 身高、高≈0.53、座面≈0.26
  assert.ok(!furniture.KINDS.bed, '床已从 KINDS 下线')
  assert.ok(sofa.w >= 520, '沙发宽 ≥ 一个身高（原 340 太小，主人 11-17 实锤）')
  assert.ok(sofa.h >= 260 && sofa.h <= 300, '沙发总高≈0.53 身高（真人比例）')
  assert.ok(furniture.KINDS.sofa.seatH > 100 && furniture.KINDS.sofa.seatH < furniture.KINDS.sofa.h * 0.6, '座面高在真人比例带内')
})

test('layoutFor：副屏在左（x<0）时家具跟着副屏工作区右下角走', () => {
  const d = fakeDisplay(-1920, 0, 1920, 1040, 'sub')
  const items = furniture.layoutFor(d, 1)
  for (const it of items) {
    assert.ok(it.x >= d.workArea.x && it.x + it.w <= d.workArea.x + d.workArea.width, '家具横向往副屏工作区内：' + it.id)
    assert.ok(it.y + it.h === d.workArea.y + d.workArea.height, '贴副屏底：' + it.id)
  }
  assert.equal(items[0].x + items[0].w, -1920 + 1920 - 30, '沙发锚在副屏右下角')
})

test('layoutFor：petScale 缩放同步（0.7 的角色配 0.7 的家具）', () => {
  const d = fakeDisplay(0, 0, 1920, 1040)
  const items = furniture.layoutFor(d, 0.7)
  const sofa = items[0]
  assert.equal(sofa.w, Math.round(furniture.KINDS.sofa.w * 0.7), '沙发宽按 scale 缩')
  assert.equal(sofa.h, Math.round(furniture.KINDS.sofa.h * 0.7), '沙发高按 scale 缩')
  assert.equal(sofa.seatTop, 1040 - Math.round(furniture.KINDS.sofa.seatH * 0.7), '座位面按 scale 缩')
})

test('layoutFor：非法输入不炸', () => {
  assert.deepEqual(furniture.layoutFor(null, 1), [], 'null 屏 → 空')
  assert.deepEqual(furniture.layoutFor({}, 1), [], '无 workArea → 空')
})

/* ---- 选屏：副屏优先 ---- */

test('pickDisplay：有副屏选副屏，没有退主屏', () => {
  const primary = Object.assign(fakeDisplay(0, 0, 1920, 1040, 'p1'), { isPrimary: true })
  const secondary = fakeDisplay(-1920, 0, 1920, 1040, 's1')
  const screen = {
    getAllDisplays: () => [primary, secondary],
    getPrimaryDisplay: () => primary
  }
  assert.equal(furniture.pickDisplay(screen).id, 's1', '副屏优先')
  assert.equal(furniture.pickDisplay({ getAllDisplays: () => [primary], getPrimaryDisplay: () => primary }).id, 'p1', '单屏退主屏')
  assert.equal(furniture.pickDisplay({ getAllDisplays: () => [] }), null, '无屏 → null')
})

/* ---- 3D 资产（莱莎2 提取链产物） ---- */

test('3D 资产在位：gltf+bin+贴图（渲染层 furn3dMount 的输入），AI 贴图已删', () => {
  const base = 'src/renderer/overlay/assets/furn3d/'
  // 0.79.0 床下线：bed.* 资产留在盘上不再加载（历史留档），只断言在用的沙发
  for (const f of ['sofa1.gltf', 'sofa1.bin', 'sofa2.gltf', 'sofa2.bin']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', base + f)), '资产存在：' + f)
  }
  for (const f of ['241.png', '242.png', '244.png', '259.png', '260.png']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', base + 'textures/' + f)), '贴图存在：' + f)
  }
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'src/renderer/overlay/assets/furn-bed.png')), 'AI 床贴图已删')
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'src/renderer/overlay/assets/furn-sofa.png')), 'AI 沙发贴图已删')
})

test('渲染层：furniture3d.js 正交相机渲染 + renderFurniture 走 3D 挂载（无 SVG/贴图兜底）', () => {
  const src = read('src/renderer/overlay/pet.js')
  assert.ok(/window\.furn3dMount/.test(src), 'renderFurniture 调 3D 挂载')
  assert.ok(!/furn-bed\.png|furn-sofa\.png/.test(src), 'AI 贴图引用清干净')
  assert.ok(!/function bedSVG|function sofaSVG|furnFallback/.test(src), 'SVG 兜底退役（画风不符的教训）')
  const f3 = read('src/renderer/overlay/furniture3d.js')
  assert.match(f3, /OrthographicCamera/, '正交相机')
  assert.match(f3, /petFurn3dReport/, '加载结果上报主进程（失败触发降级）')
  const html = read('src/renderer/overlay/index.html')
  assert.match(html, /furniture3d\.js/, 'index.html 引入 furniture3d.js')
  const css = read('src/renderer/overlay/style.css')
  assert.match(css, /\.furn canvas\.furn-canvas/, 'CSS：canvas 铺满家具矩形')
})

/* ---- pet.js 行为接线（源码级断言） ---- */

test('pet.js：家具状态进了所有自主行为守卫，拎起/暂停/隐藏都会起身', () => {
  const src = read('src/main/companion/pet.js')
  assert.ok(/const furniture = require\('\.\/furniture'\)/.test(src), '家具模块接线')
  assert.ok(/rest \|\| groundRest \|\| furnRest\) return/.test(src), 'scheduleWander 守卫含 furnRest')
  assert.match(src, /rest \|\| groundRest \|\| furnRest \|\| !state\.pos\)/, 'startWander 守卫含 furnRest')
  const drag = (src.match(/function dragStart \(anchor\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/leaveFurnitureRest\(false\)/.test(drag), '拎起先离开家具')
  const walkTo = (src.match(/function walkTo \(targetX, speed, onDone\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/leaveFurnitureRest\(false\)/.test(walkTo), '走路先离开家具')
  const vis = (src.match(/function applyVisible \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/leaveFurnitureRest\(false\)/.test(vis), '隐藏时离开家具')
  assert.ok(/function leaveFurnitureRest \(thenWander, why\)/.test(src), '有离开函数（0.90.0 起带起身原因）')
  const lv = (src.match(/function leaveFurnitureRest \(thenWander, why\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/kind: 'nap', on: false/.test(lv), '起身要关打盹演出')
  assert.ok(/pose: 'stand'/.test(lv), '起身广播站姿')
  assert.ok(/workArea\.y \+ d\.workArea\.height/.test(lv), '起身落回地面（工作区底边）')
})

test('pet.js：坐姿锚点与坐卡片同一套公式（seatTop + 0.37 舞台高）', () => {
  const src = read('src/main/companion/pet.js')
  assert.match(src, /item\.seatTop \+ stageHeight\(\) \* SIT_HIPS/, '家具坐姿锚点公式')
})

test('pet.js：0.75.8 家具默认开（显式 false 才关）+ 3D 失败降级链', () => {
  const src = read('src/main/companion/pet.js')
  const lay = (src.match(/function furnitureLayout \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/petFurnitureOn === false \|\| furn3dBroken/.test(lay), '默认开：显式关或 3D 挂了才空')
  const rep = (src.match(/function furn3dReport \(d\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(rep, '有 furn3dReport（渲染层上报处理）')
  assert.ok(/furn3dBroken = true/.test(rep), '失败置降级位')
  assert.match(src.slice(src.lastIndexOf('module.exports')), /furn3dReport/, '导出 furn3dReport')
  const rb = (src.match(/function refreshBehavior \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/furn3dBroken = false/.test(rb), 'cfg 变更解除降级（给 3D 复活机会）')
})

test('pet.js：0.75.8 napOnCommand 兜底保留——躺/盹=副屏右下角真睡着（3D 挂了也睡得着）', () => {
  const src = read('src/main/companion/pet.js')
  const nap = (src.match(/function napOnCommand \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(nap, '有 napOnCommand')
  assert.ok(/furniture\.pickDisplay\(screen\)/.test(nap), '选屏口径与家具一致（副屏优先）')
  assert.ok(/here\.id !== d\.id/.test(nap), '跨屏守卫：她不在那块屏就去不了')
  assert.ok(/kind: 'corner'/.test(nap), 'corner 语义位')
  const visit = (src.match(/function visitFurniture \(item, opt\) \{[\s\S]*?\n  \}\n\}/) || [])[0] || ''
  assert.ok(/120000 \+ Math\.random\(\) \* 120000/.test(visit), '真睡着：自发 2~4 分钟（旧 30~60s 假寐已废）')
  assert.ok(/persistent: true, corner: true/.test(src), '点播=持续睡到被叫醒')
  const desc = (src.match(/function describeActivity \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/副屏右下角闭眼睡着/.test(desc), '自我状态感知认识 corner 位')
  assert.ok(!/kind === 'bed'/.test(desc), '0.79.0 床下线：describeActivity 不再有床分支')
  assert.ok(/闭眼睡着（真睡着/.test(desc), '沙发打盹=真睡着（原床语义迁沙发）')
})

test('pet.js：visitCornerNap 已定义（0.75.7 漏定义的 ReferenceError 已补）', () => {
  const src = read('src/main/companion/pet.js')
  assert.ok(/function visitCornerNap \(\) \{/.test(src), '有定义（mood 低迷+家具关的分流不再炸）')
})

test('pet.js：boot 广播家具 + 探访定时器独立于 walkMode；导出 furnitureCommand', () => {
  const src = read('src/main/companion/pet.js')
  const boot = (src.match(/function boot \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/pushFurniture\(\)/.test(boot), 'boot 广播家具布局')
  assert.ok(/scheduleFurnitureVisit\(\)/.test(boot), 'boot 排自主探访')
  const pushTo = (src.match(/function pushTo \(win\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/pet:furniture/.test(pushTo), '新窗补发家具（防错过 boot 广播）')
  assert.ok(/furnitureCommand/.test(src.slice(src.lastIndexOf('module.exports'))), '导出家具点播')
  const sched = (src.match(/function scheduleFurnitureVisit \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(!/walkMode/.test(sched), '探访定时器不看 walkMode（默认 off 也能去窝着）')
})

test('pet.js：自主探访跨屏守卫+随机门+低迷真睡迁沙发+「自选沙发或卡片」（主人原话）', () => {
  const src = read('src/main/companion/pet.js')
  const tryV = (src.match(/function tryFurnitureVisit \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/dispNow\.id !== lay\.displayId/.test(tryV), '她不在家具那块屏就不去（0.90.0 修 d 作用域：变量提到 try 外）')
  assert.ok(/moodLowNow\(\)/.test(tryV), '读心情（缝①联动）')
  assert.ok(!/kind === 'bed'/.test(tryV), '0.79.0 床下线：探访逻辑不再找床')
  assert.ok(/visitFurniture\(sofa, \{ nap: true \}\)/.test(tryV), '低迷→沙发真睡着（原偏床迁沙发）')
  assert.ok(/visitFurniture\(sofa, \{\}\)/.test(tryV), '不低迷可去沙发')
  assert.ok(/restOnCard\(pick\.item\)/.test(tryV), '也可去卡片（0.90.0 起经 seatPlan 裁决，合格卡片才坐）')
  const low = (src.match(/function moodLowNow \(\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(/v == null \? NaN : Number\(v\)/.test(low), 'Number(null)=0 陷阱已堵（取值链判 NaN）')
  assert.ok(/n < 0\.3/.test(low), '低迷阈值 0.3')
  assert.ok(/kind: 'nap', on: true/.test(src), '打盹演出广播保留')
})

test('pet.js：furnitureCommand 床词改道沙发打盹（0.79.0 床下线，路由不悬空）', () => {
  const src = read('src/main/companion/pet.js')
  const fc = (src.match(/function furnitureCommand \(kind\) \{[\s\S]*?\n\}/) || [])[0] || ''
  assert.ok(fc, '有 furnitureCommand')
  assert.match(fc, /const want = 'sofa'/, '目标恒为沙发')
  assert.match(fc, /const nap = kind === 'bed'/, '床词→nap 语义（沙发打盹）')
  assert.match(fc, /visitFurniture\(item, \{ nap, persistent: true \}\)/, '点播=持续（真睡着到被叫醒）')
})

/* ---- petBridge 路由（可裸跑的真值断言） ---- */

test('petBridge：躺/盹词优先家具，家具下线时兜底右下角真睡着（不再透传死词 grp_wish_01）', async () => {
  const pb = require('../src/main/petBridge')
  // 无 electron 的裸 node 环境：state.visible=false → furnitureCommand 返回 {ok:false}
  // 关键断言：返回里有 sit 字段=被状态机接管，而不是广播死词
  const r = await pb.invoke('pet_act', { actions: ['去床上躺会儿'] })
  assert.ok(r.sit, '躺词被状态机接管')
  assert.match(r.note, /状态机/)
  const r2 = await pb.invoke('pet_act', { actions: ['去沙发上坐会'] })
  assert.ok(r2.sit, '沙发词被状态机接管')
  const src = read('src/main/petBridge.js')
  assert.match(src, /pet\.napOnCommand\(\)/, '家具 null 时兜底 napOnCommand（副屏右下角）')
})

test('petBridge：wishWordsIn 认得家具生活词', () => {
  const pb = require('../src/main/petBridge')
  assert.ok(pb.wishWordsIn('困了，去床上躺一会儿').includes('躺下'), '床词 → 躺下')
  /* 0.75.8 修：沙发词必须保留「沙发」字样——降级成「坐下」会让 act() 的沙发路由
   * （furnitureCommand('sofa')）永远接不到，床上被 already 拦死（17:33 真机实锤） */
  assert.ok(pb.wishWordsIn('沙发上歇会吧').includes('沙发'), '沙发词 → 沙发（保留字样进沙发路由）')
})

/* ---- 模型认知（源码级断言） ---- */

test('pet_act 工具描述教了生活词；session.js 注入家具存在感（0.79.0 沙发口径）', () => {
  const tool = read('src/assistant/core/tools/pet.js')
  const desc = tool.slice(tool.indexOf("name: 'pet_act'"), tool.indexOf("name: 'pet_set'"))
  assert.ok(!/去床上躺会儿/.test(desc), '0.79.0 床下线：工具描述不再教床词')
  assert.ok(/躺下\/打盹\/犯困/.test(desc), '工具描述教躺/盹词（窝沙发真睡着）')
  assert.ok(/去沙发上坐会/.test(desc), '工具描述含沙发词')
  const sess = read('src/assistant/core/core/session.js')
  assert.ok(/【家里的家具】/.test(sess), '每轮注入家具存在感')
  assert.ok(!/床和沙发|去床上/.test(sess), '0.79.0 家具注入不再提床')
  assert.ok(/屏幕内的移动与姿态，不代表现实身体或生理睡眠/.test(sess), '说明屏幕角色休息状态的现实边界')
})
