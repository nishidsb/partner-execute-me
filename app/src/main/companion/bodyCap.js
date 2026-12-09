'use strict'
/**
 * bodyCap — 当前身体的能力表与表达落地（0.89.0 进化任务书 主线 E）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 之前没有任何一层回答「她现在的身体能做什么」——模型想写「我出去走走冷静
 * 一下」，提示词里也没有一句拦着。桌宠是桌前坐姿的小人，声称走出房间/
 * 端茶递水/拥抱牵手就是言行穿帮（任务书 E2 点名的原例）。
 *
 * ── 这一层做三件事（不做第四件）────────────────────────────────
 *   ① CAPABILITY：当前形象的能力表（姿态/可做动作/情绪近似/不支持的现实动作）。
 *      动作词全部来自真实存在的动作词表（context.js 的表现工具说明 + 渲染层
 *      动作映射），不发明新动作。视觉自然度另见 DEFERRED A05——裁决通过≠看着自然。
 *   ② ground()：高频互动意图 → 当前身体可执行的表达（任务书 E2 的落地管线）。
 *      意图认不出来就返回 unknown——宁可少做，不硬演。
 *   ③ claimsImpossible()：一句台词里有没有「身体做不到的现实动作」声称。
 *      命中就整句咽回去（stageRunner.speak 的闸），绝不改写她的台词。
 *
 * 纯函数/常量表，无状态、无 IO。
 */

/** 当前形象的能力表。动作词是渲染层真的认识的名字，不是愿望清单。 */
const CAPABILITY = {
  posture: '桌前坐姿的小人：可以小范围走动、坐下、站起来、趴下打盹；现实物理上碰不到电脑外的世界，但角色生活叙事里可以自然提吃饭、休息、打盹',
  /** 可做动作（真实动作词） */
  canDo: ['挥手', '打招呼', '再见', '叉腰', '抱臂', '害羞', '卖萌', '坐下', '站起来',
    '拍手', '加油', '比耶', '耳语', '伸懒腰', '晃脚', '慌张', '等一下', '托腮',
    '点头', '侧看', '前倾', '思考', '趴下打盹', '小范围走动'],
  /** 情绪 → 近似表达（Spine 没有专用情绪动作时用这些近演） */
  approxEmotion: {
    开心: ['拍手', '伸懒腰'],
    害羞: ['害羞'],
    生气: ['叉腰', '抱臂'],
    委屈: ['抱臂'],
    惊讶: ['慌张'],
    认同: ['点头'],
    不认同: ['抱臂'],
    困倦: ['趴下打盹'],
    专注: ['托腮', '思考'],
    安慰: ['耳语'],
    兴奋: ['拍手', '加油'],
    疑惑: ['侧看', '思考']
  },
  /** 不支持的现实动作——台词里声称做了这些就是穿帮 */
  unsupported: [
    '走出房间/离开电脑桌', '开关门窗', '端茶倒水/做饭烧水',
    '拿起/递/接现实物品', '拥抱/牵手/摸头（他没有可触碰的身体）',
    '坐到他身边/腿上', '现实中的购物、跑腿、出行'
  ]
}

/** 台词里的「不可能现实动作」扫描表。只抓明确声称已经做/正在做的现实动作，
 *  不抓比喻（「心都飞出去了」不命中）。 */
const IMPOSSIBLE_RES = [
  { re: /(走出了?|跑出了?|离开了?)(房间|屋子|电脑|家门|桌子)/u, real: '离开桌前' },
  { re: /(?<![说传发流放])出去了/u, real: '出门' },
  { re: /出去(走走|转转|逛逛|透(个)?气|冷静|待(一)?会)/u, real: '离开桌前' },
  { re: /去(了?)(厨房|客厅|阳台|外面|楼下|超市|便利店|院子)/u, real: '离开桌前' },
  { re: /(端|递|拎|揣)(来|过去|了|着)/u, real: '拿递现实物品' },
  { re: /(拿起|掏出|翻开了?)(手机|钱包|钥匙|书包|杯子)/u, real: '拿现实物品' },
  { re: /(开了?|关了?)(门|窗)/u, real: '开关门窗' },
  { re: /(泡|煮|烧|热|倒)(了)?(一)?(杯|壶|碗|锅)?(茶|咖啡|面|饭|粥|水|牛奶)/u, real: '做饭烧水' },
  { re: /(抱(住|了|着)(你|他|了)|牵(着|起|了)(手|你|他)|摸(了?摸?)(头|你的头))/u, real: '触碰他' },
  { re: /(坐(到|在|上)?(你|他)(的?身边|跟前|腿上|旁边)|走到(你|他)(的?身边|跟前))/u, real: '坐到他身边' },
  { re: /(买|带了?)(了?)?(东西|菜|奶茶|零食)(回来|回家)/u, real: '现实出行' }
]

/**
 * 一句台词里有没有身体做不到的现实动作声称。
 * @returns {string} 命中的动作类别；没命中返回 ''
 */
function claimsImpossible (text) {
  const t = String(text == null ? '' : text)
  if (!t) return ''
  for (const x of IMPOSSIBLE_RES) {
    if (x.re.test(t)) return x.real
  }
  return ''
}

/**
 * 高频互动意图 → 当前身体可执行的表达（E2 落地管线）。
 * 每条 = 动作（真实动作词）+ 身体上「怎么做」的说法（台词生成链拿去组织语言）。
 * 认不出意图 → { ok:false, why:'unknown' }——宁可少做，不硬演。
 */
const GROUNDS = [
  { intent: '需要冷静/一个人待会', match: /(冷静|静静|透气|一个人待|缓一缓)/u,
    actions: ['等一下'], how: '收起手上的事，转向自己的小屏幕，安静一小会（就在桌前，不离开）' },
  { intent: '欢迎回来', match: /(回来|回来了|我回来了)/u,
    actions: ['挥手', '打招呼'], how: '从屏幕前抬起头，朝他挥手' },
  { intent: '道别/他要出门', match: /(出门|去上班|先走了|拜拜|再见)/u,
    actions: ['再见', '挥手'], how: '朝他挥挥手，目送（人离开屏幕她就说不了话了）' },
  { intent: '被夸', match: /(夸|真棒|真不错|好厉害)/u,
    actions: ['害羞'], how: '略低头，手在脸侧（害羞的小动作）' },
  { intent: '被批评', match: /(批评|说你两句|不对|错了|不应该)/u,
    actions: ['抱臂'], how: '抱着手臂听完，不顶嘴也不夸张道歉' },
  { intent: '被要求安静', match: /(安静|别说话|少说话)/u,
    actions: ['点头'], how: '点点头，收起手上的话头，继续做自己的事（活不停）' },
  { intent: '她道歉', match: /(对不起|抱歉|是我不对)/u,
    actions: ['害羞', '耳语'], how: '凑近一点小声说，别演下跪、别演大哭' },
  { intent: '道谢', match: /(谢谢|多亏你)/u,
    actions: ['拍手'], how: '拍拍手，晃一下脚' },
  { intent: '疑惑/没听懂', match: /(没听懂|什么意思|再说一遍)/u,
    actions: ['侧看', '思考'], how: '侧头看他一眼，托腮想一想' },
  { intent: '兴奋分享', match: /(太好了|好开心|你看你看)/u,
    actions: ['拍手', '加油'], how: '拍手，身体前倾（excited 的近演）' },
  { intent: '困了/夜深', match: /(困了|夜深|睡觉|先睡了)/u,
    actions: ['趴下打盹'], how: '趴在桌上打盹或按自己的作息自然道晚安去休息（不与用户睡眠主体混淆）' },
  { intent: '不打扰他', match: /(在忙|先不打扰|你先忙)/u,
    actions: ['前倾', '思考'], how: '前倾看一眼确认，然后转回自己的事' }
]

function ground (intentText) {
  const t = String(intentText == null ? '' : intentText)
  if (!t) return { ok: false, why: 'empty' }
  for (const g of GROUNDS) {
    if (g.match.test(t)) return { ok: true, intent: g.intent, actions: g.actions, how: g.how }
  }
  return { ok: false, why: 'unknown' }
}

/** 能力表的自检（E3：进入能力表的动作必须真实存在——对齐 context.js 的词表） */
const KNOWN_ACTIONS = new Set(['挥手', '打招呼', '再见', '叉腰', '抱臂', '害羞', '卖萌', '坐下', '站起来',
  '拍手', '加油', '比耶', '耳语', '伸懒腰', '晃脚', '慌张', '等一下', '托腮',
  '点头', '侧看', '前倾', '思考', '趴下打盹', '小范围走动'])

function audit () {
  const bad = []
  for (const a of CAPABILITY.canDo) if (!KNOWN_ACTIONS.has(a)) bad.push('canDo:' + a)
  for (const [k, list] of Object.entries(CAPABILITY.approxEmotion)) {
    for (const a of list) if (!KNOWN_ACTIONS.has(a)) bad.push(k + ':' + a)
  }
  for (const g of GROUNDS) {
    for (const a of g.actions) if (!KNOWN_ACTIONS.has(a)) bad.push('ground(' + g.intent + '):' + a)
  }
  return { ok: bad.length === 0, bad }
}

module.exports = { CAPABILITY, GROUNDS, audit, ground, claimsImpossible }
