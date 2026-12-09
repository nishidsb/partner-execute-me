'use strict'
/**
 * workFeedback — 他对她的成果的明确评价（0.89.0 进化任务书 A2）
 *
 * ── 修的是什么 ──────────────────────────────────────────────────
 * 以前她说完「做完了一件事」，他喜欢还是不喜欢，这件事没有任何去处——
 * 下一个项目选题、回味、分享倾向都跟没发生过一样。「用户明确喜欢或批评
 * 某个成果时，后续项目选择可以受到影响」在中间断了一节。
 *
 * ── 规则（全部确定性，不猜语气） ────────────────────────────────
 *   · 只认**明确评价**：喜欢/真棒/不错 ｜ 不喜欢/不太行/没意思…
 *   · 且评价对象得是**她的成果**：点到了作品标题，或明确说「你写的/你的作品/这篇」。
 *     「我今天过的不错」「这部电影不喜欢」不是对她的成果说话，一律不落账。
 *   · 批评要先于喜欢判：「不喜欢」里含「喜欢」，顺序反了就会记成喜欢。
 *   · 一次评价记一次账；后续行为影响（选题偏置/回味）由 projects 与 echoHint 承担。
 *
 * 纯函数，不落盘、不调模型。
 */

/** 明确批评（先判！「不喜欢」包含「喜欢」） */
const CRIT_RE = /(不喜欢|不太行|不好看|没意思|别写这种|差点意思|无聊|别再写|下次别写)/u
/** 明确喜欢 */
const PRAISE_RE = /(很喜欢|挺喜欢|真不错|真棒|写得真好|很好看|挺好看|有意思|可爱|厉害)/u

/** 评价对象是她的成果：点到了标题，或明确指向「你写的/你的作品/这篇/那篇/这册」 */
function aboutHers (t, hitTitle) {
  if (hitTitle) return true
  return /(你(写的|做的|画的|整理的|收的)|你的(作品|文章|笔记|册子|清单|小东西|成果))|(那篇|这篇|这册|那册|你的这(篇|册|个))/u.test(t)
}

/**
 * 从一句话里提取对她的成果的评价。
 * @param {string} text 他说的话
 * @param {string[]} titles 她手头/最近成果的标题（active + 最近 done）
 * @returns {{kind:'liked'|'criticized', title:string, why:string}|null} 没有明确评价返回 null
 */
function extract (text, titles) {
  const t = String(text == null ? '' : text).trim()
  if (!t || t.length > 200) return null
  const list = (Array.isArray(titles) ? titles : []).map((x) => String(x || '').trim()).filter(Boolean)
  const hitTitle = list.find((x) => t.includes(x)) || ''
  if (!aboutHers(t, hitTitle)) return null
  if (CRIT_RE.test(t)) return { kind: 'criticized', title: hitTitle, why: '明确批评' }
  if (PRAISE_RE.test(t)) return { kind: 'liked', title: hitTitle, why: '明确喜欢' }
  return null
}

module.exports = { CRIT_RE, PRAISE_RE, extract, aboutHers }
