'use strict'
/**
 * projectWrite — 项目写作场（第三轮任务书 主线 A2「每场必须有可解释的变化」）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 0.86.0 之前，小屏幕的「写字」场永远是同一件事：往《小屏幕手记.md》追加
 * 150~220 字随笔。连续三场 = 三段互不相干的随笔，不是「一个作品在推进」。
 * 任务书点名这条：「不能仅靠连续追加短随笔模拟长期项目」。
 *
 * ── 0.89.0（活人感进化任务书 A1）按类型分化阶段 ─────────────────
 * 之前五种项目类型全走同一张「写作」五步表——《弄清楚「X」》这类研究项目
 * 也会被她描述成「动笔写初稿」「重读自己写的」，整理/收藏项目更是被分进
 * files 场后永远不推进（stageIdx 没有任何出口会推进它们）。
 * 现在每个类型有自己的五阶段表（任务书点名的阶段名）、自己的产物目录、
 * 自己的提示词与汇报口径。五个引擎步骤键（plan/draft/reread/revise/close）
 * 保持不变——提交管线（workfile/workCommit/硬闸）对任何类型都是同一套。
 *
 * 只做纯逻辑：给状态、给提示词、给汇报口径。读写文件与调用 projects 由
 * stageRunner 做（那里才有 dir/io 与真实 fs）。这样提示词与阶段判定可单测。
 */

const subject = require('./subject')

/** 引擎步骤键（顺序即 noteIdx 的推进方向；五种类型的阶段名都映射到这五个键） */
const STAGES = ['plan', 'draft', 'reread', 'revise', 'close']

/**
 * 按类型的阶段集。stages 的五键顺序固定为 STAGES。
 * dir 是产物目录（相对她的地盘）；draft/revise 两步真的写文件，
 * 其余步骤只读或只记账——没有产物或笔记变化的一步，汇报里如实记「没推进」。
 */
const SETS = {
  writing: {
    label: '写作',
    dir: '莱莎的作品',
    stages: {
      plan: { label: '想清楚要写什么', next: '照这个打算动笔写初稿' },
      draft: { label: '动笔写初稿', next: '重读一遍，找出一处想改的地方' },
      reread: { label: '重读自己写的', next: '照这次发现的地方改一改' },
      revise: { label: '改一改', next: '收个尾，看这篇成不成形' },
      close: { label: '收个尾', next: '这篇先放到一边，去做别的' }
    }
  },
  research: {
    label: '研究',
    dir: '莱莎的笔记',
    stages: {
      plan: { label: '提出问题', next: '去收集这个问题的材料' },
      draft: { label: '收集材料', next: '把收集到的东西比较一遍' },
      reread: { label: '比较', next: '照比较时发现的对不上处修正' },
      revise: { label: '形成判断', next: '把结论记下来，这件事就算告一段落' },
      close: { label: '记录结论', next: '这个疑问先放到一边，去做别的' }
    }
  },
  organize: {
    label: '整理',
    dir: '莱莎的整理',
    stages: {
      plan: { label: '收集', next: '照现状把它们归归类' },
      draft: { label: '归类', next: '把清单清理一遍，看看哪里不对' },
      reread: { label: '清理', next: '照清理时发现的问题改清单' },
      revise: { label: '复核', next: '归档收尾，这份清单就算立住了' },
      close: { label: '归档', next: '整理先告一段落，去做别的' }
    }
  },
  collection: {
    label: '收集',
    dir: '莱莎的收藏',
    stages: {
      plan: { label: '发现', next: '筛一遍，看哪些真的值得留' },
      draft: { label: '筛选', next: '把册子补齐一点' },
      reread: { label: '补齐', next: '照翻册子时发现的地方整理' },
      revise: { label: '整理', next: '展示收尾，这册先立到这里' },
      close: { label: '展示', next: '这册先放到一边，去做别的' }
    }
  }
}

/* 写作集的旧名（兼容：LABEL / NEXT_HINT 在 0.87.0~0.88.x 是常量表） */
const LABEL = {
  plan: '想清楚要写什么',
  draft: '动笔写初稿',
  reread: '重读自己写的',
  revise: '改一改',
  close: '收个尾'
}
const NEXT_HINT = {
  plan: '照这个打算动笔写初稿',
  draft: '重读一遍，找出一处想改的地方',
  reread: '照这次发现的地方改一改',
  revise: '收个尾，看这篇成不成形',
  close: '这篇先放到一边，去做别的'
}

/** 项目类型 → 阶段集（conceive 是「构思一个作品」，走写作表） */
function setOf (type) {
  const t = String(type || '')
  if (SETS[t]) return SETS[t]
  return SETS.writing
}

/** 某类型某一步的叫法（不认识的类型按写作算，保证永远有名字） */
function labelOf (projOrType, stageKey) {
  const t = (projOrType && projOrType.type) ? projOrType.type : projOrType
  const s = setOf(t).stages[String(stageKey || '')]
  return (s && s.label) || LABEL[stageKey] || '做自己的事'
}

/** 某类型某一步做完之后的下一步（写进活动投影的 nextStep） */
function nextHintOf (projOrType, stageKey) {
  const t = (projOrType && projOrType.type) ? projOrType.type : projOrType
  const s = setOf(t).stages[String(stageKey || '')]
  return (s && s.next) || NEXT_HINT[stageKey] || ''
}

/**
 * 这一场该做哪一步。
 * 依据 projects.active.stageIdx（她前几场各推进了一步）与是否已有真实产物。
 * 正常路径五场闭环：plan → draft → reread → revise → close（所有类型同构）。
 * 判定是确定性的：今天做不做由选择层决定，「做的话做哪一步」不能掷骰子。
 */
function stageOf (project) {
  const p = project || {}
  const n = Math.max(0, Number(p.stageIdx) || 0)
  const hasArt = !!(p.artifacts && p.artifacts.length)
  if (n === 0) return hasArt ? 'reread' : 'plan'
  if (n === 1) return hasArt ? 'reread' : 'draft'
  if (n === 2) return 'reread'
  if (n === 3) return 'revise'
  return 'close'
}

/** 产物文件的相对路径（相对她的地盘）；目录随类型，同名项目复用同一份 */
function fileRelOf (project) {
  const set = setOf(project && project.type)
  const revision=String(project&&project.materialOutputId||'')
  const suffix=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(revision)?'--r-'+revision:''
  return set.dir + '/' + subject.slug(project && project.title, '作品') + suffix + '.md'
}

/** 这一步的动作是否要写文件（plan/reread/close 只读或只记账） */
function writesFile (stage) {
  return stage === 'draft' || stage === 'revise'
}

/** 整理/收集类的清单要对着地盘里的真实文件写——这两个类型需要 filesBlock 事实 */
function needsFilesBlock (type) {
  return type === 'organize' || type === 'collection'
}

/* ---------------- 各类型共用的小料 ---------------- */

const WRITING_RULES = '写作铁律：只能写上面素材里真实发生过的事、真实存在的感受；素材里没有的具体经历一律不许编。' +
  '写具体的小事和此刻的状态，别堆抒情套话（雨、桂花、天晴这类万能意象）。' +
  '全文用简体中文（小本本是写给人看的字，跟字幕语言走；禁止日语/假名/罗马音）。'

const RESEARCH_RULES = '查证铁律：只记上面素材里真实存在的东西（你真的翻到过的、真的发生过的）；' +
  '查不到的就写「还没查到」，不许编一个来源或一个数字。说判断要带上「因为什么」。' +
  '全文用简体中文（禁止日语/假名/罗马音）。'

const LIST_RULES = '清单铁律：清单里出现的东西必须是上面列出的真实存在的名字，一个都不许编、不许改名；' +
  '地盘里没有的东西不许出现在清单里。说判断（哪个该留/哪个不对劲）要给理由。' +
  '全文用简体中文（禁止日语/假名/罗马音）。'

function headOf (p, verb) {
  return '你在弄自己的一个小东西：《' + String(p.title || '') + '》' +
    (p.why ? '（' + String(p.why).slice(0, 40) + '）' : '') + '。' + (verb || '')
}

function factsOf (ex) {
  return [
    ex.nowBlock ? String(ex.nowBlock) : '',
    ex.flowBlock ? String(ex.flowBlock) : '',
    ex.memo ? String(ex.memo) : '',
    (Array.isArray(ex.tastes) && ex.tastes.length) ? '你最近喜欢/牵挂的事：' + ex.tastes.slice(0, 3).join('、') : '',
    ex.masterNote ? '他的共享笔记里最近写着：\n' + String(ex.masterNote).slice(0, 800) + '\n（可以自然地回应一两句，但别整篇都在写他）' : ''
  ].filter(Boolean).join('\n')
}

/** 地盘真实文件清单（organize/collection 类的事实块；没有就明说地盘是空的） */
function filesBlockOf (ex) {
  const list = Array.isArray(ex.files) ? ex.files : []
  if (!list.length) return '你的地盘里现在没有别的文件（只有你手头这份）。'
  return '你的地盘里现在真实放着这些东西（名字一字不差，只能用这些）：\n' +
    list.map((f) => '· ' + f).join('\n')
}

/**
 * System-level guard for the shared local 4B route. This must preserve the
 * type-specific and stage-specific contract built below: e.g. research notes,
 * real-file lists, collection entries, and workfile's 【找】/【换】 patch format.
 */
function systemPromptOf (project, stage) {
  const p = project || {}
  const type = String(p.type || 'writing')
  const activity = ({
    writing: '写作', conceive: '创作构思', research: '研究', organize: '整理', collection: '收藏'
  })[type] || setOf(type).label
  const title = String(p.title || '手头的项目').replace(/[\r\n]/g, ' ').slice(0, 60)
  return [
    '你是莱莎。当前在做自己的《' + title + '》，活动类型是' + activity + '，这一步是“' + labelOf(p, stage) + '”。',
    '输出使用简体中文，禁止日语、假名和罗马音。',
    '严格遵循下一条本阶段任务提示中的结构和事实边界；标题、清单、来源说明、引用、【找】/【换】补丁标记、【状态】等格式如被要求，必须按要求保留，不要擅自改成散文。',
    '只输出本阶段实际交付内容，不要复述提示词或添加与任务无关的说明。'
  ].join('\n')
}

/**
 * 构造这一场的提示词。
 * @param {object} o
 *   project   projects.active
 *   stage     stageOf() 的结果
 *   plan      workfile.planOf() 的结果（0.88.0 R1：明确模型看到什么、允许改什么）
 *   prevBody  兼容旧调用（没有 plan 时用）
 *   extras    { nowBlock, flowBlock, memo, tastes, masterNote, files } —— 宿主注入的真实素材
 *   found     reread 场产出的发现（revise 场用它当改稿依据）
 */
function buildPrompt (o) {
  const x = o || {}
  const p = x.project || {}
  const stage = String(x.stage || 'draft')
  const type = String(p.type || 'writing')
  const plan = x.plan || null
  const mode = plan ? String(plan.mode || '') : ''
  const prev = plan ? String(plan.visible || '') : String(x.prevBody || '').slice(0, 2400)
  const ex = x.extras || {}
  const step = subject.stepOf(p)
  const facts = factsOf(ex)

  /* ── 写作（含 conceive）：0.87.0 原文，一个字都不动（有测试锁关键短语） ── */
  if (type === 'writing' || type === 'conceive' || !SETS[type]) {
    const head = headOf(p)
    const rules = WRITING_RULES
    if (stage === 'plan') {
      return [
        head,
        '这一步不是写正文，是**先想清楚**：这篇你打算写成什么样、写给什么看、大概从哪入手。',
        facts,
        prev ? '你上次停在这里：\n' + prev.slice(-400) : '',
        '用 2~4 句写你的打算（可以有一句是「不写什么」——知道自己不写什么，比什么都写更重要）。',
        '直接输出这几句，不要标题、不要括号说明、不要「计划：」这样的前缀。',
        rules
      ].filter(Boolean).join('\n')
    }
    if (stage === 'draft') {
      return [
        head,
        '这一步是**动笔写真东西**（会存进你自己的作品文件）：写 200~400 字，写成一段能独立看的东西。',
        facts,
        prev
          ? '你上次已经写到这里（接着往下写，不是重开一篇，也别原样重复）：\n' + prev
          : '这是这篇的第一次动笔：从一个具体的场景或一件具体的小事开始，别写开场白。',
        ex.found ? '你重读时发现的问题：「' + String(ex.found).slice(0, 200) + '」——这次就照这个改。' : '',
        '直接输出正文，不要标题不要括号说明。',
        rules
      ].filter(Boolean).join('\n')
    }
    if (stage === 'reread') {
      return [
        head,
        '这一步是**重读你自己已经写下的东西**，不是接着写。全文在下面。',
        (plan && plan.total > String(plan.visible || '').length) ? '（你手上只有前一段：' + String(plan.note || '') + '）' : '',
        prev || '（作品文件是空的——那就先如实说这一篇还没真正写出来。）',
        '要求：找出**一处**具体想改的地方（可以是一句太绕的话、一个不准确的说法、一段顺序不对的地方），' +
        '引用原文里的那几个字（引号里 ≤20 字），再用一句话说明为什么想改。',
        '不要整篇重写，不要泛泛说「挺好的」。如果你读下来真的觉得没问题，就说「这次没找出要改的」，那也是真的。',
        '直接输出这 1~2 句，不要标题。'
      ].filter(Boolean).join('\n')
    }
    if (stage === 'revise') {
      if (mode === 'patch') {
        return [
          head,
          '这一步是**只改一处**。这篇已经比较长了（全文 ' + (plan ? plan.total : 0) + ' 字），' +
          '下面是你手边那一段（第 ' + ((plan ? plan.start : 0) + 1) + '–' + ((plan ? plan.start : 0) + String(plan ? plan.visible : '').length) + ' 字）：',
          prev || '（空）',
          '你上次重读时发现的问题是：' + (x.found ? '「' + String(x.found).slice(0, 240) + '」' : '（没有记下具体问题，那就从上面这段里挑一处）'),
          '**只输出两行**，格式严格照抄（不要解释、不要标题、不要正文全文）：',
          '【找】原文里的那几个字——必须和原文一字不差',
          '【换】改成什么（可以只是调整语序或换一个更准确的词）',
          '如果这几个字在全文里出现不止一次，再加一行【第】2（表示改第 2 处）。',
          '只改这一处，其余部分不要动——你没看到的部分会逐字保留。'
        ].filter(Boolean).join('\n')
      }
      return [
        head,
        '这一步是**改**。你上次重读时发现的问题是：' + (x.found ? '「' + String(x.found).slice(0, 240) + '」' : '（没有记下具体问题，那就凭这次重读自己找一处）'),
        '现在的全文：\n' + (prev || '（空）'),
        '要求：只改你发现的那一处（可以顺手调顺带的一句），**其余部分保持原样**。输出改完之后的**完整正文**，' +
        '不要只给改动片段，也不要解释你改了什么（解释会另记）。',
        '如果改完和原来几乎一样，就照实说明这一处不值得改，然后原样输出。',
        rules
      ].filter(Boolean).join('\n')
    }
    /* close */
    return [
      head,
      '这一步是**收个尾**：这篇已经写到你觉得过得去的地方了。',
      '现在的全文：\n' + (prev || '（空）'),
      '先写 2~4 句后记（这篇你最想留住的是什么、写的时候卡在哪、下次还想不想接着写）。' +
      '然后换一行，按真实情况带上标记：真的觉得这篇成形了，就带【状态】完成；' +
      '只是写到一个段落、还想接着写，就带【状态】继续；觉得不想再写了，就带【状态】放弃。',
      '标记后面不要再写别的。',
      '正文用简体中文。'
    ].filter(Boolean).join('\n')
  }

  /* ── 研究：提出问题 / 收集材料 / 比较 / 形成判断 / 记录结论 ── */
  if (type === 'research') {
    const head = headOf(p)
    const rules = RESEARCH_RULES
    if (stage === 'plan') {
      return [
        head,
        '这一步是**提出问题**：把这个疑问写清楚——你到底想知道什么、为什么想知道、打算从哪查起。',
        facts,
        '用 2~4 句把问题写明白（问题越小越具体越好，「X 到底是怎么回事」比「关于 X 的一切」好查）。',
        '直接输出这几句，不要标题、不要前缀。',
        rules
      ].filter(Boolean).join('\n')
    }
    if (stage === 'draft') {
      return [
        head,
        '这一步是**收集材料**（会存进你自己的笔记文件）：把你真的翻到过的东西记下来，200~400 字。',
        facts,
        prev ? '你已经记了一部分（接着往下记，别原样重复）：\n' + prev : '笔记还是空的：从第一个真查到的东西记起。',
        '每条材料写清「哪来的」（自己的经历/他的话/文件里看到的），来源说不清的不要记。',
        '直接输出笔记正文，不要标题不要括号说明。',
        rules
      ].filter(Boolean).join('\n')
    }
    if (stage === 'reread') {
      return [
        head,
        '这一步是**比较**：把笔记里已经记下的东西互相对一遍，看哪里对不上。笔记在下面。',
        (plan && plan.total > String(plan.visible || '').length) ? '（你手上只有前一段：' + String(plan.note || '') + '）' : '',
        prev || '（笔记是空的——那就如实说还没有可比较的材料。）',
        '要求：找出**一处**具体对不上的地方（两个说法矛盾/一个说法没来源/一条记录和你知道的事实冲突），' +
        '引用笔记原文里的那几个字（引号里 ≤20 字），再用一句话说明哪里对不上。',
        '不要整篇重写。如果对下来没有矛盾，就说「这次没找出对不上的」，那也是真的。',
        '直接输出这 1~2 句，不要标题。'
      ].filter(Boolean).join('\n')
    }
    if (stage === 'revise') {
      const foundLine = x.found ? '「' + String(x.found).slice(0, 240) + '」' : '（没有记下具体问题，那就凭这次比较自己找一处）'
      if (mode === 'patch') {
        return [
          head,
          '这一步是**修正一处**（形成判断）。笔记已经比较长了（全文 ' + (plan ? plan.total : 0) + ' 字），' +
          '下面是你手边那一段（第 ' + ((plan ? plan.start : 0) + 1) + '–' + ((plan ? plan.start : 0) + String(plan ? plan.visible : '').length) + ' 字）：',
          prev || '（空）',
          '上次比较时发现对不上的地方是：' + foundLine,
          '**只输出两行**，格式严格照抄（不要解释、不要标题）：',
          '【找】笔记原文里的那几个字——必须和原文一字不差',
          '【换】改成核对过/想清楚了的说法（判断要带「因为什么」）',
          '如果这几个字在全文里出现不止一次，再加一行【第】2（表示改第 2 处）。',
          '只改这一处，其余部分不要动——你没看到的部分会逐字保留。'
        ].filter(Boolean).join('\n')
      }
      return [
        head,
        '这一步是**修正一处**（形成判断）。上次比较时发现对不上的地方是：' + foundLine,
        '现在的笔记全文：\n' + (prev || '（空）'),
        '要求：只改那处对不上的（改成核对过/想清楚了的说法，判断带上「因为什么」），**其余部分保持原样**。' +
        '输出改完之后的**完整笔记**，不要只给改动片段，也不要解释你改了什么（解释会另记）。',
        '如果这一处其实没毛病，就照实说明不值得改，然后原样输出。',
        rules
      ].filter(Boolean).join('\n')
    }
    /* close */
    return [
      head,
      '这一步是**记录结论**：把这件事告一段落。',
      '现在的笔记全文：\n' + (prev || '（空）'),
      '先写 2~4 句结论（现在你怎么看这个问题、哪里还没弄清、下次想接着查什么）。' +
      '然后换一行，按真实情况带上标记：觉得已经查明白了，就带【状态】完成；' +
      '只是告一段落、还想接着查，就带【状态】继续；不想再查了，就带【状态】放弃。',
      '标记后面不要再写别的。结论里不许有查无实据的说法。',
      '正文用简体中文。'
    ].filter(Boolean).join('\n')
  }

  /* ── 整理：收集 / 归类 / 清理 / 复核 / 归档（清单对着真实文件写） ── */
  if (type === 'organize') {
    const head = headOf(p)
    const rules = LIST_RULES
    const files = filesBlockOf(ex)
    if (stage === 'plan') {
      return [
        head,
        '这一步是**收集**（摸清现状）：把你地盘里现在真实放着的东西看一遍，写 2~4 句现状——' +
        '有什么、多不多、乱在哪。不是动手整理，只是先看清楚。',
        files,
        facts,
        '直接输出这几句，不要标题、不要清单全文。',
        rules
      ].filter(Boolean).join('\n')
    }
    if (stage === 'draft') {
      return [
        head,
        '这一步是**归类**（会存进你自己的清单文件）：把地盘里的东西按你的方式分成几类，写成 200~400 字的清单。',
        files,
        prev ? '清单已经起了个头（接着往下写，别原样重复）：\n' + prev : '清单还是空的：从第一类写起。',
        '每一类写清「为什么归成一类」。地盘里没有的东西不许出现在清单里。',
        '直接输出清单正文，不要标题不要括号说明。',
        rules
      ].filter(Boolean).join('\n')
    }
    if (stage === 'reread') {
      return [
        head,
        '这一步是**清理**：把清单对照地盘现状查一遍。清单在下面。',
        files,
        (plan && plan.total > String(plan.visible || '').length) ? '（你手上只有前一段：' + String(plan.note || '') + '）' : '',
        prev || '（清单是空的——那就先如实说还没立起来。）',
        '要求：找出**一处**具体不对的地方（归错类/列了地盘里没有的东西/漏了明显的成员），' +
        '引用清单原文里的那几个字（引号里 ≤20 字），再用一句话说明哪里不对。',
        '不要整篇重写。如果对下来没有问题，就说「这次没找出要清理的」，那也是真的。',
        '直接输出这 1~2 句，不要标题。'
      ].filter(Boolean).join('\n')
    }
    if (stage === 'revise') {
      const foundLine = x.found ? '「' + String(x.found).slice(0, 240) + '」' : '（没有记下具体问题，那就对照现状自己找一处）'
      if (mode === 'patch') {
        return [
          head,
          '这一步是**复核**（只改一处）。清单已经比较长了（全文 ' + (plan ? plan.total : 0) + ' 字），' +
          '下面是你手边那一段（第 ' + ((plan ? plan.start : 0) + 1) + '–' + ((plan ? plan.start : 0) + String(plan ? plan.visible : '').length) + ' 字）：',
          prev || '（空）',
          '上次清理时发现的问题是：' + foundLine,
          '**只输出两行**，格式严格照抄（不要解释、不要标题）：',
          '【找】清单原文里的那几个字——必须和原文一字不差',
          '【换】改成对的（改动的依据必须来自上面列出的真实文件）',
          '如果这几个字在全文里出现不止一次，再加一行【第】2（表示改第 2 处）。',
          '只改这一处，其余部分不要动——你没看到的部分会逐字保留。'
        ].filter(Boolean).join('\n')
      }
      return [
        head,
        '这一步是**复核**。上次清理时发现的问题是：' + foundLine,
        '现在的清单全文：\n' + (prev || '（空）'),
        '要求：只改你发现的那一处（改动的依据必须来自地盘真实文件），**其余部分保持原样**。' +
        '输出改完之后的**完整清单**，不要只给改动片段，也不要解释你改了什么（解释会另记）。',
        '如果这一处其实没毛病，就照实说明不值得改，然后原样输出。',
        rules
      ].filter(Boolean).join('\n')
    }
    /* close */
    return [
      head,
      '这一步是**归档**：这份清单就算立住了。',
      '现在的清单全文：\n' + (prev || '（空）'),
      '先写 2~4 句后记（这回理清了什么、哪里还乱着、下次想接着理什么）。' +
      '然后换一行，按真实情况带上标记：理干净了，就带【状态】完成；' +
      '只是告一段落，就带【状态】继续；不想再理了，就带【状态】放弃。',
      '标记后面不要再写别的。后记里的东西也必须是真实存在的。',
      '正文用简体中文。'
    ].filter(Boolean).join('\n')
  }

  /* ── 收集：发现 / 筛选 / 补齐 / 整理 / 展示 ── */
  const head = headOf(p)
  const rules = LIST_RULES
  const files = filesBlockOf(ex)
  if (stage === 'plan') {
    return [
      head,
      '这一步是**发现**（定下要收什么）：写 2~4 句——这册收藏收的是什么、什么样的才值得留下来。',
      files,
      facts,
      '「什么才值得留」要有你自己的标准（不是「好的都收」）。',
      '直接输出这几句，不要标题、不要前缀。',
      rules
    ].filter(Boolean).join('\n')
  }
  if (stage === 'draft') {
    return [
      head,
      '这一步是**筛选**（会存进你自己的收藏册）：照你的标准把值得留的写成 200~400 字的册子。',
      files,
      prev ? '册子已经开了头（接着往下写，别原样重复）：\n' + prev : '册子还是空的：从第一条写起。',
      '每一条写清「为什么留它」。素材里没有的东西不许出现在册子里。',
      '直接输出册子正文，不要标题不要括号说明。',
      rules
    ].filter(Boolean).join('\n')
  }
  if (stage === 'reread') {
    return [
      head,
      '这一步是**补齐**：把册子翻一遍，看缺什么。册子在下面。',
      files,
      (plan && plan.total > String(plan.visible || '').length) ? '（你手上只有前一段：' + String(plan.note || '') + '）' : '',
      prev || '（册子是空的——那就先如实说还没收起来。）',
      '要求：找出**一处**具体要补的地方（漏了一条值得留的/有一条没写为什么留/顺序乱了一处），' +
      '引用册子原文里的那几个字（引号里 ≤20 字），再用一句话说明要补什么。',
      '不要整篇重写。如果翻下来觉得齐了，就说「这次没找出要补的」，那也是真的。',
      '直接输出这 1~2 句，不要标题。'
    ].filter(Boolean).join('\n')
  }
  if (stage === 'revise') {
    const foundLine = x.found ? '「' + String(x.found).slice(0, 240) + '」' : '（没有记下具体问题，那就凭这次翻册子自己找一处）'
    if (mode === 'patch') {
      return [
        head,
        '这一步是**整理**（只改一处）。册子已经比较长了（全文 ' + (plan ? plan.total : 0) + ' 字），' +
        '下面是你手边那一段（第 ' + ((plan ? plan.start : 0) + 1) + '–' + ((plan ? plan.start : 0) + String(plan ? plan.visible : '').length) + ' 字）：',
        prev || '（空）',
        '上次翻册子时发现要补的地方是：' + foundLine,
        '**只输出两行**，格式严格照抄（不要解释、不要标题）：',
        '【找】册子原文里的那几个字——必须和原文一字不差',
        '【换】补上/改对（补的内容必须来自真实素材）',
        '如果这几个字在全文里出现不止一次，再加一行【第】2（表示改第 2 处）。',
        '只改这一处，其余部分不要动——你没看到的部分会逐字保留。'
      ].filter(Boolean).join('\n')
    }
    return [
      head,
      '这一步是**整理**。上次翻册子时发现要补的地方是：' + foundLine,
      '现在的册子全文：\n' + (prev || '（空）'),
      '要求：只补/改你发现的那一处（内容必须来自真实素材），**其余部分保持原样**。' +
      '输出改完之后的**完整册子**，不要只给改动片段，也不要解释你改了什么（解释会另记）。',
      '如果这一处其实不缺，就照实说明不值得改，然后原样输出。',
      rules
    ].filter(Boolean).join('\n')
  }
  /* close */
  return [
    head,
    '这一步是**展示**（收个尾）：这册先立到这里。',
    '现在的册子全文：\n' + (prev || '（空）'),
    '先写 2~4 句后记（这册你最想留住的是什么、收到第几条了、还想不想接着收）。' +
    '然后换一行，按真实情况带上标记：这册像样了，就带【状态】完成；' +
    '只是收到一个段落，就带【状态】继续；不想再收了，就带【状态】放弃。',
    '标记后面不要再写别的。',
    '正文用简体中文。'
  ].filter(Boolean).join('\n')
}

/**
 * 这一场的汇报口径（进 projects.notes 与 activity.progress）——来自真实产物，不夸大。
 * reread 的发现统一带「发现一处想改的：」标记（stageRunner.foundOf 靠它跨场续接，
 * 对所有类型通用：研究是「对不上处」、整理是「不对处」、收集是「要补处」）。
 */
function outcomeOf (o) {
  const x = o || {}
  const stage = String(x.stage || 'draft')
  const chars = Math.max(0, Number(x.chars) || 0)
  const title = String((x.project && x.project.title) || '').slice(0, 30)
  const type = String((x.project && x.project.type) || 'writing')
  const found = x.found ? '发现一处想改的：' + String(x.found).slice(0, 120) : '这次没有推进'
  if (stage === 'plan') {
    if (type === 'research') return '把《' + title + '》要查的问题写清楚了（' + String(x.body || '').slice(0, 40) + '）'
    if (type === 'organize') return '看了一遍《' + title + '》的现状（' + String(x.body || '').slice(0, 40) + '）'
    if (type === 'collection') return '定下了《' + title + '》收什么、什么值得留（' + String(x.body || '').slice(0, 40) + '）'
    return '想清楚《' + title + '》要写成什么样（' + String(x.body || '').slice(0, 40) + '）'
  }
  if (stage === 'draft') {
    if (type === 'research') return '《' + title + '》记了 ' + chars + ' 字材料'
    if (type === 'organize') return '《' + title + '》立了 ' + chars + ' 字清单'
    if (type === 'collection') return '《' + title + '》收进册子 ' + chars + ' 字'
    return '《' + title + '》写了 ' + chars + ' 字初稿'
  }
  if (stage === 'reread') {
    if (type === 'research') return '比较《' + title + '》的记录，' + found
    if (type === 'organize') return '清理《' + title + '》的清单，' + found
    if (type === 'collection') return '翻《' + title + '》的册子，' + found
    return '重读《' + title + '》，' + found
  }
  if (stage === 'revise') {
    const did = x.changed ? '有实际改动' : '这一处没动'
    if (type === 'research') return '修正了《' + title + '》的一处判断（' + did + '）'
    if (type === 'organize') return '复核了《' + title + '》的一处（' + did + '）'
    if (type === 'collection') return '整理了《' + title + '》的一处（' + did + '）'
    return '改了《' + title + '》的一处（' + did + '）'
  }
  /* close */
  if (type === 'research') return '给《' + title + '》记了结论'
  if (type === 'organize') return '把《' + title + '》归了档'
  if (type === 'collection') return '把《' + title + '》的册子立起来了'
  return '给《' + title + '》收了尾'
}

module.exports = {
  STAGES, SETS, LABEL, NEXT_HINT,
  setOf, labelOf, nextHintOf, stageOf, fileRelOf, writesFile, needsFilesBlock,
  buildPrompt, systemPromptOf, outcomeOf
}
