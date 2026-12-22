'use strict'

const provenance = require('./writingProvenance')

/*
 * Narrow publication guard for character-authored personal notes.  Chinese
 * character overlap is not an entailment test: it rejects normal paraphrases
 * and still cannot prove an arbitrary sentence true.  Keep this deliberately
 * limited to high-risk, detectable real-scene and completed-work claims.
 * Negation/virtual settings apply only in the same clause, not to a later
 * assertion. Unlisted wording is
 * not certified as true; this is one outlet guard, not a semantic fact checker.
 */

const CLAIMS = [
  ['unsupported-time-detail', /(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|深夜)\s*[零〇一二两三四五六七八九十\d]{1,3}\s*点(?:半|[零〇一二两三四五六七八九十\d]{1,2}\s*分?)?/g],
  ['unsupported-physical-scene', /空荡的房间|房间里|屋里|窗外|窗边|抽屉里|桌面上|书桌上|厨房里|走廊里|纸页|纸张|纸上|纸面|笔尖|纸本|墨水.{0,5}干|月光|桂花|雨滴|风声|茶杯|咖啡杯|黄铜.{0,6}笔记本|月光水配方/g],
  ['unsupported-sensory-detail', /键盘[^。！？；\n]{0,24}(?:敲击|撞击|声|响)|(?:指尖|手心|掌心).{0,8}(?:温热|冰凉|发冷|发烫)|屏幕.{0,6}(?:发冷|刺眼|泛蓝)|(?:听见|听到|闻到|尝到|摸到|触到).{0,12}(?:声音|香味|气味|味道|温度|触感|敲击|风|雨|纸|杯)|(?:纸页|纸张).{0,8}(?:发软|柔软|潮湿|粗糙|发凉|温热)/g],
  ['unsupported-weather-observation', /雨(?:还|仍|正|又)?在下|雨声.{0,8}(?:小一点|小了|变小|更大|很响)|屏幕的光.{0,5}(?:有点冷|发冷|刺眼)/g],
  ['unsupported-physical-action', /(?:我|莱莎).{0,12}(?:打开了?(?:窗户|窗)|走出门|出门|散步|路过|喝了|吃了|闻到|听到|听见|摸到|捧起|翻着.{0,8}(?:本子|笔记本|手记)|看到.{0,10}(?:雨|花|窗外|月光))/g],
  ['unsupported-physical-gesture', /(?:手腕|手臂).{0,10}(?:悬着|悬在|搭在|抬着|落在)|(?:手指|指尖|手背|掌心)(?:上|间)?[^，。！？；\n]{0,10}(?:墨水|墨迹)|墨迹.{0,8}(?:刚(?:刚)?落(?:下)?|刚写下|还没干|未干)/g],
  ['unsupported-cloud-storage', /(?:存进|保存到|上传到|同步到|放进)(?:了)?(?:云里|云端|云空间|服务器|网上)(?:里)?(?:了)?/g],
  ['unsupported-work-progress', /第\s*[零〇一二两三四五六七八九十百千万\d]+\s*个?字/g],
  ['unsupported-work-history', /(?:(?:已经|累计|总共|一共)(?:写|完成|修改|整理|阅读|读)(?:完|好|下)?(?:了|过)?|(?:写|完成|修改|整理|阅读|读)(?:过|了|完了|好了))(?:的)?\s*(?:好几|[零〇一二两三四五六七八九十百千万几数\d]+)\s*(?:个)?(?:字符|字|篇(?:文章|手记|日记|笔记)?|本(?:书)?|份(?:草稿)?)/g]
]

function textOf (value) {
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n')
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim()
}

function normalized (value) {
  return textOf(value).normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

function clausePrefix (body, at) {
  return body.slice(Math.max(0, at - 36), at).split(/[，,。！？；;：:\n]|但是|可是|不过|却|而是/u).at(-1)
}

function negatedNear (body, at) {
  const prefix = clausePrefix(body, at)
  // Do not let "没有别的事，窗外..." or "不需要写字，但纸上..."
  // negate an independent observation. Only a bounded negative predicate applies.
  return /(?:没(?:有)?|并未|无法|不能|看不到|听不到|闻不到|摸不到|不在|不存在|不是)(?:(?!只有|不仅|不只).){0,5}$/u.test(prefix) ||
    /(?:不需要|无需|不用|不必)(?:再|真的|实际|亲自|去|来|试着|观察|看|听|闻|触摸|接触|想象|看到|听到|闻到){0,4}$/u.test(prefix)
}

function negatedClaim (body, at, phrase, kind) {
  // "不是我想保留的，是我写过的三篇..." still asserts the work.
  if (kind === 'unsupported-work-history') {
    return /(?:没有|并未|未曾|不曾|没)(?:曾经)?$/u.test(clausePrefix(body, at))
  }
  return negatedNear(body, at) || /^(?:我|莱莎)(?:没有|没|并未|无法|不能|看不到|听不到|闻不到|摸不到)/u.test(phrase)
}

function figurativeScene (body, at, phrase, kind) {
  if (!['unsupported-physical-scene','unsupported-work-history'].includes(kind)) return false
  const prefix = clausePrefix(body, at)
  // An explicitly imagined location is not evidence of a real room. This
  // exemption does not cover senses/actions elsewhere in the sentence.
  if (kind==='unsupported-physical-scene' &&
      /^(?:空荡的房间|房间里|屋里|窗外|窗边|厨房里|走廊里)$/.test(phrase) &&
      /(?:虚拟|想象|虚构)(?:中|出来|出|的|里){0,3}(?:小|那间|一间)?$/u.test(prefix)) return true
  const suffix = body.slice(at + phrase.length, at + phrase.length + 8)
  return /(?:仿佛|好像|就像|像是|像|如同|好比)(?:一[个只片页缕束]|那[个只片页缕束])?$/u.test(prefix) &&
    /^(?:一样|一般|似的|般)/u.test(suffix)
}

function supportedQuotation (body, at, phrase, materials) {
  if (!materials.some(source => normalized(source.content).includes(normalized(phrase)))) return false
  // Quoting a documented sentence is allowed. The attribution must belong to
  // this quote; a story mentioned earlier cannot license later real assertions.
  for (const [left, right] of [['“', '”'], ['「', '」'], ['『', '』'], ['"', '"']]) {
    let start = 0
    while ((start = body.indexOf(left, start)) >= 0) {
      const end = body.indexOf(right, start + left.length)
      if (end < 0) break
      if (at > start && at + phrase.length <= end) {
        const prefix = body.slice(Math.max(0, start - 50), start).split(/[。！？；\n]/u).at(-1)
        if (/(?:故事|小说|原文|文档|他说|她说|写道|写着|引文|引用|设定|虚构|想象)/u.test(prefix)) return true
      }
      start = end + right.length
    }
  }
  return false
}

function supportsActorClaim (bundle, kind, phrase) {
  if (!bundle) return false
  const domains = kind === 'unsupported-time-detail' ? ['time'] :
    ['unsupported-work-progress', 'unsupported-work-history', 'unsupported-cloud-storage'].includes(kind) ? ['digital-operation'] : ['physical-observation']
  return bundle.actorEvidence.some(source => domains.includes(source.domain) && normalized(source.content).includes(normalized(phrase)))
}

function validate (content, spec) {
  const s = spec || {}
  if (s.strict !== true && s.mode !== 'personal-note') return { ok: true, reason: '' }
  const body = textOf(content)
  if (!body) return { ok: false, reason: 'empty-output' }
  const supplied = s.sourceBundle || s.evidence
  const source = provenance.read(supplied, { roleId: s.roleId, workspace: s.workspace })
  // A legacy mixed string can still inform reflection, but cannot silently gain
  // authority over the author's current surroundings or completed work.
  if (!source.ok && source.reason !== 'legacy-untyped-evidence') return { ok: false, reason: 'grounding-source-invalid', contentFactVerified: false }
  if (s.sourceBundle && !source.ok) return { ok: false, reason: 'grounding-source-invalid', contentFactVerified: false }
  const bundle = source.ok ? source.bundle : null
  const quotedMaterials = bundle ? bundle.quotedMaterials : typeof supplied === 'string' ? [{ content: supplied }] : []
  const unsupported = []

  for (const [kind, expression] of CLAIMS) {
    expression.lastIndex = 0
    let match
    while ((match = expression.exec(body))) {
      const phrase = match[0]
      if (!negatedClaim(body, match.index, phrase, kind) &&
          !figurativeScene(body, match.index, phrase, kind) &&
          !supportedQuotation(body, match.index, phrase, quotedMaterials) &&
          !supportsActorClaim(bundle, kind, phrase)) {
        unsupported.push({ kind, phrase })
      }
      if (match[0] === '') expression.lastIndex++
    }
  }

  if (unsupported.length) return { ok: false, reason: 'unsupported-detail', claims: unsupported.slice(0, 8), contentFactVerified: false }
  return { ok: true, reason: '', checked: true, evidenceMode: bundle ? 'typed-source-bundle' : 'legacy-quotes-only', contentFactVerified: false }
}

module.exports = { validate }
