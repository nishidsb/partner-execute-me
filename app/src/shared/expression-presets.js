/* Shared expression/action presets for 0008_01 (verified against
 * 0008_01.skel / gesture DriverDefs). Used by main text extraction and the
 * renderer multi-track expression mixer. */
;(function (root) {
  'use strict'

  // Missing-in-0008_01 catalog groups remapped onto real 0008_01 animations.
  const GROUP_OVERRIDES_0008 = {
    grp_b_01: ['motion_add_F_001_active', 'motion_add_G_001_active', 'motion_add_E_001_active'],
    grp_b_02: ['motion_add_F_048_active', 'motion_add_G_048_active', 'motion_add_E_001_active'],
    grp_b_03: ['motion_add_F_002_active', 'motion_add_G_002_active', 'motion_add_E_001_active'],
    grp_b_05: ['motion_add_F_049_active', 'motion_add_G_049_active', 'motion_add_E_002_active'],
    grp_b_07: ['motion_add_F_044_active', 'motion_add_G_044_active', 'motion_add_E_001_active'],
    grp_b_12: ['motion_add_F_040_active', 'motion_add_G_040_active', 'motion_add_E_006_active'],
    grp_b_13: ['motion_add_F_005_active', 'motion_add_G_005_active', 'motion_add_E_003_active'],
    grp_fg_026: ['motion_add_F_048_active', 'motion_add_G_048_active', 'motion_add_E_005_active'],
    grp_fg_032: ['motion_add_F_045_active', 'motion_add_G_045_active', 'motion_add_E_001_active'],
    grp_fg_111: ['motion_add_F_030_active', 'motion_add_G_051_active'],
    grp_fg_106: ['motion_add_F_027_active', 'motion_add_G_027_active', 'motion_add_E_003_active'],
    grp_fg_107: ['motion_add_F_030_active', 'motion_add_G_030_active'],
    grp_fg_108: ['motion_add_F_033_active', 'motion_add_G_033_active'],
    grp_fg_115: ['motion_add_F_044_active', 'motion_add_G_044_active'],
    grp_fg_126: ['motion_add_F_048_active', 'motion_add_G_051_active'],
    grp_fg_127: ['motion_add_F_005_active', 'motion_add_G_051_active'],
    grp_fg_132: ['motion_add_F_045_active', 'motion_add_G_051_active'],
    grp_fg_206: ['motion_add_G_027_active', 'motion_add_F_027_active'],
    grp_fg_207: ['motion_add_G_030_active', 'motion_add_F_030_active'],
    grp_fg_208: ['motion_add_G_033_active', 'motion_add_F_033_active'],
    grp_fg_211: ['motion_add_G_030_active', 'motion_add_F_051_active'],
    grp_fg_215: ['motion_add_G_044_active', 'motion_add_F_044_active'],
    grp_fg_226: ['motion_add_G_048_active', 'motion_add_F_051_active'],
    grp_fg_227: ['motion_add_G_005_active', 'motion_add_F_051_active'],
    grp_fg_232: ['motion_add_G_045_active', 'motion_add_F_051_active'],
    grp_fg_027: ['motion_add_F_005_active', 'motion_add_G_005_active'],
    // Stand pose variants: map to real 0008_01 F/G/E/D building blocks.
    grp_fg_g_006: ['motion_add_F_004_active', 'motion_add_G_004_active', 'motion_add_E_001_active'],
    grp_fg_g_007: ['motion_add_F_019_active', 'motion_add_G_019_active', 'motion_add_E_001_active'],
    grp_fg_g_009: ['motion_add_F_030_active', 'motion_add_G_030_active', 'motion_add_E_003_active'],
    grp_eh_14: ['motion_add_E_001_active', 'motion_add_F_001_active', 'motion_add_G_001_active'],
    grp_eh_15: ['motion_add_E_001_active', 'motion_add_F_005_active', 'motion_add_G_005_active'],
    grp_eh_16: ['motion_add_E_001_active', 'motion_add_F_002_active', 'motion_add_G_002_active'],
    grp_eh_24: ['motion_add_E_002_active', 'motion_add_F_001_active', 'motion_add_G_001_active'],
    grp_eh_25: ['motion_add_E_002_active', 'motion_add_F_005_active', 'motion_add_G_005_active'],
    grp_eh_26: ['motion_add_E_002_active', 'motion_add_F_002_active', 'motion_add_G_002_active'],
    grp_eh_34: ['motion_add_E_003_active', 'motion_add_F_001_active', 'motion_add_G_001_active'],
    grp_eh_35: ['motion_add_E_003_active', 'motion_add_F_005_active', 'motion_add_G_005_active'],
    grp_eh_36: ['motion_add_E_003_active', 'motion_add_F_002_active', 'motion_add_G_002_active'],
    grp_eh_44: ['motion_add_E_004_active', 'motion_add_F_001_active', 'motion_add_G_001_active'],
    grp_eh_45: ['motion_add_E_004_active', 'motion_add_F_005_active', 'motion_add_G_005_active'],
    grp_eh_46: ['motion_add_E_004_active', 'motion_add_F_002_active', 'motion_add_G_002_active'],
    grp_eh_54: ['motion_add_E_005_active', 'motion_add_F_001_active', 'motion_add_G_001_active'],
    grp_eh_55: ['motion_add_E_005_active', 'motion_add_F_005_active', 'motion_add_G_005_active'],
    grp_eh_56: ['motion_add_E_005_active', 'motion_add_F_002_active', 'motion_add_G_002_active'],
    grp_eh_64: ['motion_add_E_006_active', 'motion_add_F_001_active', 'motion_add_G_001_active'],
    grp_eh_65: ['motion_add_E_006_active', 'motion_add_F_005_active', 'motion_add_G_005_active'],
    grp_eh_66: ['motion_add_E_006_active', 'motion_add_F_002_active', 'motion_add_G_002_active']
  }

  function preset (id, label, triggers, body, driver, fx, brow, eye, mouth) {
    return {
      id, label, triggers,
      body: body || [],
      driver: driver || null,
      fx: fx || null,
      brow: brow || null,
      eye: eye || null,
      mouth: mouth || null
    }
  }

  const PRESET_LIST = [
    preset('happy', '开心/灿笑', ['开心', '高兴', '灿笑', '大笑', '喜悦', '太棒了', '好耶', 'happy', 'joy', '嬉しい', '楽しい'],
      ['motion_add_F_018_active', 'motion_add_G_018_active', 'motion_add_E_001_active'], 'happy_h_1', null,
      'facial_eyebrow_002_idle', 'facial_eye_004_active', 'facial_mouth_001_active'),
    preset('smile', '轻笑/微笑', ['轻笑', '微笑', '抿嘴笑', '浅笑', '微笑む', '笑顔', '笑う', 'smile', 'laugh'],
      ['motion_add_F_030_active', 'motion_add_G_051_active', 'motion_add_E_002_active'], 'happy_n_1', null,
      'facial_eyebrow_003_idle', 'facial_eye_005_active', 'facial_mouth_002_active'),
    preset('shy', '害羞/脸红捂嘴', ['害羞', '脸红', '羞', '埋脸', '捂嘴', '照れる', '恥ずかしい', '照れ', 'blush', 'shy', 'embarrassed'],
      ['motion_add_F_030_active', 'motion_add_G_030_active', 'motion_add_E_003_active'], 'shy_h_1', 'facial_add_blush_001_on',
      'facial_eyebrow_004_idle', 'facial_eye_006_active', 'facial_mouth_111_active'),
    preset('surprised', '惊讶/瞪眼吓一跳', ['惊讶', '吃惊', '吓一跳', '瞪眼', '惊', '愣住', 'びっくり', '驚', 'ドキッ', 'surprised', 'shock'],
      ['motion_add_F_017_active', 'motion_add_G_017_active', 'motion_add_E_006_active'], 'neutral_h_1', 'facial_add_pale_on',
      'facial_eyebrow_005_idle', 'facial_eye_007_active', 'facial_mouth_003_active'),
    preset('think', '思考/托腮歪头', ['思考', '托腮', '沉思', '歪头', '想事情', '思索', '考え', '首をかしげる', 'think'],
      ['motion_add_F_027_active', 'motion_add_G_027_active', 'motion_add_E_003_active'], 'neutral_l_1', null,
      'facial_eyebrow_006_idle', 'facial_eye_008_active', 'facial_mouth_004_active'),
    preset('confused', '疑惑/眨眼歪头', ['疑惑', '疑惑不解', '不解', '困惑', '歪着头', '嗯？', 'confused'],
      ['motion_add_F_027_active', 'motion_add_G_051_active', 'motion_add_E_003_active'], 'tease_l_3', null,
      'facial_eyebrow_007_idle', 'facial_eye_009_active', 'facial_mouth_005_active'),
    preset('agree', '认同/真诚点头', ['认同', '点头', '真诚回应', '附和', '赞同', '好的', 'うん', '頷', 'nod', 'agree', 'acknowledge'],
      ['motion_add_F_001_active', 'motion_add_G_001_active', 'motion_add_E_001_active'], 'neutral_n_1', null,
      'facial_eyebrow_008_idle', 'facial_eye_010_active', 'facial_mouth_006_active'),
    preset('disagree', '否定/摇头不服气', ['否定', '摇头', '不服气', '不行', '不好', '不同意', '首を振る', 'shake', 'disagree'],
      ['motion_add_F_002_active', 'motion_add_G_002_active', 'motion_add_E_002_active'], 'angry_l_1', null,
      'facial_eyebrow_009_idle', 'facial_eye_011_active', 'facial_mouth_007_active'),
    preset('proud', '叉腰得意/哼', ['叉腰', '得意', '哼', '骄傲', '自信', '展示', 'ふん', 'proud'],
      ['motion_add_F_002_active', 'motion_add_G_002_active', 'motion_add_E_004_active'], 'angry_h_1', null,
      'facial_eyebrow_010_idle', 'facial_eye_012_active', 'facial_mouth_008_active'),
    preset('playful', '俏皮/比耶卖萌', ['俏皮', '比耶', '卖萌', '猫爪', '眨眼', '坏笑', 'いたずら', 'playful', 'tease'],
      ['motion_add_F_042_active', 'motion_add_G_051_active', 'motion_add_E_001_active'], 'tease_h_1', null,
      'facial_eyebrow_011_idle', 'facial_eye_013_active', 'facial_mouth_009_active'),
    preset('comfort', '温柔安慰/倾听', ['温柔', '安慰', '倾听', '认真听', '安静回应', '摸摸', 'なでなで', 'comfort', 'listen'],
      ['motion_add_F_048_active', 'motion_add_G_048_active', 'motion_add_E_005_active'], 'cuddle_l_1', null,
      'facial_eyebrow_012_idle', 'facial_eye_014_active', 'facial_mouth_010_active'),
    preset('sad', '难过/垂眼失落', ['难过', '伤心', '失落', '垂下眼', '沮丧', '失望', '悲しい', 'sad', 'down'],
      ['motion_add_F_005_active', 'motion_add_G_005_active', 'motion_add_E_005_active'], 'sad_l_1', null,
      'facial_eyebrow_013_idle', 'facial_eye_015_active', 'facial_mouth_012_active'),
    preset('aggrieved', '委屈/泪目', ['委屈', '泪目', '想哭', '哭', '眼泪', '泣く', 'cry', 'tear'],
      ['motion_add_F_030_active', 'motion_add_G_030_active', 'motion_add_E_003_active'], 'crying_l_1', 'facial_add_tear_001_on',
      'facial_eyebrow_014_idle', 'facial_eye_016_active', 'facial_mouth_013_active'),
    preset('awkward', '尴尬无奈/叹气流汗', ['尴尬', '无奈', '叹气', '流汗', '汗', '窘迫', 'ため息', 'awkward', 'sweat'],
      ['motion_add_F_005_active', 'motion_add_G_005_active', 'motion_add_E_002_active'], 'neutral_l_2', 'facial_add_sweat_on',
      'facial_eyebrow_001_idle', 'facial_eye_017_active', 'facial_mouth_014_active'),
    preset('sleepy', '困倦/伸懒腰打哈欠', ['困倦', '困了', '伸懒腰', '打哈欠', '哈欠', '犯困', '眠い', 'sleepy', 'tired'],
      ['motion_add_F_040_active', 'motion_add_G_040_active', 'motion_add_E_006_active'], 'tease_l_1', null,
      'facial_eyebrow_002_idle', 'facial_eye_003_active', 'facial_mouth_015_active'),
    preset('wave', '挥手招呼/告别', ['挥手', '招呼', '告别', '再见', '拜拜', '你好', '手を振る', 'バイバイ', 'wave', 'bye', 'hello'],
      ['motion_add_F_004_active', 'motion_add_G_004_active', 'motion_add_E_001_active'], 'happy_h_2', null,
      'facial_eyebrow_003_idle', 'facial_eye_004_active', 'facial_mouth_002_active'),
    preset('excited', '兴奋/欢呼加油', ['兴奋', '激动', '欢呼', '加油', '打气', '太好了', 'やった', 'excited', 'cheer'],
      ['motion_add_F_018_active', 'motion_add_G_018_active', 'motion_add_E_001_active'], 'happy_h_3', 'facial_add_blush_002_on',
      'facial_eyebrow_002_idle', 'facial_eye_004_active', 'facial_mouth_001_active'),
    preset('angry', '生气/恼怒', ['生气', '恼怒', '不爽', '气愤', '怒る', 'angry'],
      ['motion_add_F_003_active', 'motion_add_G_003_active', 'motion_add_E_004_active'], 'angry_h_1', null,
      'facial_eyebrow_009_idle', 'facial_eye_011_active', 'facial_mouth_016_active'),
    preset('hug', '抱抱/亲近', ['抱抱', '拥抱', '贴贴', '一起', '亲近', '抱きしめ', 'hug'],
      ['motion_add_F_019_active', 'motion_add_G_019_active', 'motion_add_E_001_active'], 'cuddle_h_1', 'facial_add_blush_003_on',
      'facial_eyebrow_003_idle', 'facial_eye_004_active', 'facial_mouth_002_active'),
    preset('clap', '拍手/鼓掌', ['拍手', '鼓掌', '祝贺', '恭喜', 'パチパチ', 'clap'],
      ['motion_add_F_050_active', 'motion_add_G_050_active', 'motion_add_E_001_active'], 'happy_n_1', null,
      'facial_eyebrow_002_idle', 'facial_eye_004_active', 'facial_mouth_001_active'),
    preset('whisper', '悄悄话/耳语', ['悄悄话', '耳语', '小声', '嘘', '耳打ち', 'whisper'],
      ['motion_add_F_044_active', 'motion_add_G_044_active', 'motion_add_E_001_active'], 'shy_l_1', null,
      'facial_eyebrow_004_idle', 'facial_eye_006_active', 'facial_mouth_111_active')
  ]

  const PRESETS = {}
  const ALIASES = {}
  for (const p of PRESET_LIST) {
    PRESETS[p.id] = p
    ALIASES[p.id.toLowerCase()] = p.id
    ALIASES[p.label] = p.id
    for (const t of p.triggers) ALIASES[t] = p.id
  }

  const EXPRESSION_ALIASES = {
    blush: 'facial_add_blush_001_on', 脸红: 'facial_add_blush_001_on', 害羞: 'facial_add_blush_001_on',
    sweat: 'facial_add_sweat_on', 汗: 'facial_add_sweat_on', 流汗: 'facial_add_sweat_on', 尴尬: 'facial_add_sweat_on',
    tear: 'facial_add_tear_001_on', 泪: 'facial_add_tear_001_on', 泪目: 'facial_add_tear_001_on', 哭: 'facial_add_tear_001_on',
    pale: 'facial_add_pale_on', 苍白: 'facial_add_pale_on', 吓一跳: 'facial_add_pale_on'
  }

  const STAGE_ACTION_RE = /笑|哭|泣|泪|睑|眼|眉|嘴|唇|脸|颊|耳|发烫|发热|红|羞|怒|生气|哼|叹|惊|愣|呆|点头|摇头|低头|抬头|垂眼|望|看|盯|凝视|转眼|视线|目光|手|臂|指|拳|掌|肩|腰|腿|脚|坐|站|走|跑|跳|转身|转身子|伸|缩|靠|退|前倾|后仰|歪|倾|侧|抖|颤|握|捂|遮|托|扶|拍|挥|招|摸|揉|挠|抱|摊|举|眨|眯|瞪|噘|撇嘴|撅嘴|咬牙|咬|舔|呼吸|深吸|吐气|咽|沉默|停住|轻轻|微微|缓缓|悄悄|默默|忍不住|露出|浮现|泛起|扬起|垂下|移开|别开|低下|抚|拍一拍|戳|撞|躲|凑|蹲|跪|趴|躺|蜷|瑟缩|僵|耸肩|摊手|叉腰|抱臂|比耶|招手|挥手|摇头|颔首|照れ|恥ず|笑う|微笑|頷|首を|振る|驚|びっくり|手を|腕を|肩|腰|目|視線|顔|頬|耳|口|唇|指|拳|伸び|座る|立ち|歩|振り返|ため息|息|呟|見上げ|見下|うつむ|そっぽ|目を|手で|頬杖|押さ|覆|握|挙げ|下げ|傾|よろ|ふら|隠|触|なで|抱き|寄り|のけぞ|乗り出|じっと|きょろ|ぴょこ/i

  function isTitleBody (body) {
    const b = String(body || '').trim()
    if (!b) return false
    if (/^(?:第[一二三四五六七八九十0-9]+(?:版|章|卷|部|集|回)|[A-Za-z0-9][^\s，。]{0,12}(?:版|卷|章))/.test(b)) return true
    if (/^[《「『]?[^，。！？\s]{1,10}[·・][^，。！？\s]{1,20}[》」』]?$/.test(b) && !STAGE_ACTION_RE.test(b)) return true
    return false
  }

  function isStageDirectionBody (body) {
    const b = String(body || '').trim()
    if (!b) return false
    // Titles/chapter headings (e.g. 【第一版·炼金工房】) are not stage directions.
    if (isTitleBody(b)) return false
    // Short bracket labels (e.g. 【手帳】) must not be captured by ambiguous single
    // characters such as 手/顔 in the long stage-action regex.
    if (b.length <= 3) {
      if (/(?:笑|哭|泣|羞|怒|哼|叹|惊|愣|呆|看|盯|坐|站|走|跑|跳|抱|拍|挥|招|眨|眯|瞪|咬|舔)/.test(b)) return true
      if (/(?:点头|摇头|低头|抬头|垂眼|转身|伸手|抬手|捂嘴|托腮|叉腰|抱臂|脸红|叹气|耸肩|歪头|倾身|发抖|颤抖|握拳|攥拳|侧身|俯身|抬头看|低头看|轻轻|微微|缓缓|悄悄|默默)/.test(b)) return true
      return /(?:她|他|我|少女|角色|声音|语气|神情|表情)/.test(b)
    }
    if (STAGE_ACTION_RE.test(b)) return true
    // Full narration with pronouns and movement verbs.
    if (b.length <= 24 && /(?:她|他|我|少女|角色|声音|语气|神情|表情)/.test(b)) return true
    return false
  }

  function matchPresetIds (text) {
    const t = String(text || '')
    const tl = t.toLowerCase()
    const out = []
    for (const p of PRESET_LIST) {
      for (const trigger of p.triggers) {
        const tr = String(trigger).toLowerCase()
        if (tl.includes(tr)) {
          if (!out.includes(p.id)) out.push(p.id)
          break
        }
      }
    }
    return out
  }

  /** True for any bracket body that is an expression/stage marker (not a book title). */
  function isStageMarkerBody (body) {
    const b = String(body || '').trim()
    if (!b) return false
    if (isTitleBody(b)) return false
    if (isStageDirectionBody(b)) return true
    if (matchPresetIds(b).length > 0) return true
    if (resolveExpression(b)) return true
    return false
  }

  function resolvePreset (word) {
    const w = String(word || '').trim()
    if (!w) return null
    const low = w.toLowerCase()
    if (/^preset:/i.test(low)) {
      const id = low.slice(7)
      return PRESETS[id] || null
    }
    if (PRESETS[low]) return PRESETS[low]
    if (ALIASES[w]) return PRESETS[ALIASES[w]]
    if (ALIASES[low]) return PRESETS[ALIASES[low]]
    for (const p of PRESET_LIST) {
      for (const trigger of p.triggers) {
        if (w.includes(trigger) && trigger.length >= 2) return p
      }
    }
    return null
  }

  function presetAnimations (p) {
    if (!p) return []
    const out = []
    for (const n of p.body || []) if (n && !out.includes(n)) out.push(n)
    if (p.driver) out.push('drv:' + p.driver)
    for (const n of [p.fx, p.brow, p.eye, p.mouth]) if (n && !out.includes(n)) out.push(n)
    return out
  }

  function resolveExpression (raw) {
    const s = String(raw || '').trim()
    if (!s) return null
    const low = s.toLowerCase()
    if (/^facial_[a-z0-9_]+$/i.test(s)) return s
    if (EXPRESSION_ALIASES[low]) return EXPRESSION_ALIASES[low]
    if (EXPRESSION_ALIASES[s]) return EXPRESSION_ALIASES[s]
    for (const [k, v] of Object.entries(EXPRESSION_ALIASES)) {
      if (s.includes(k)) return v
    }
    return null
  }

  function splitExprList (raw) {
    return String(raw || '').split(/[,，、+/]/).map((x) => x.trim()).filter(Boolean)
  }

  const api = {
    PRESET_LIST,
    PRESETS,
    ALIASES,
    GROUP_OVERRIDES_0008,
    EXPRESSION_ALIASES,
    isStageDirectionBody,
    isStageMarkerBody,
    isTitleBody,
    matchPresetIds,
    resolvePreset,
    presetAnimations,
    resolveExpression,
    splitExprList
  }
  root.RyzaExpressionPresets = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
