'use strict'

// A read-only projection of card temperament and established growth. This is
// a timing preference, never authority to bypass presence or spend a budget.
const BALANCED = Object.freeze({ archetype: 'balanced', proactiveScale: 1, freeGapScale: 1, burstScale: 1, quietFloorScale: 1, gestureBias: 0.5 })
const OUTGOING = Object.freeze({ archetype: 'outgoing', proactiveScale: 1.15, freeGapScale: 0.85, burstScale: 1.15, quietFloorScale: 1, gestureBias: 0.4 })
const RESERVED = Object.freeze({ archetype: 'reserved', proactiveScale: 0.8, freeGapScale: 1.4, burstScale: 0.65, quietFloorScale: 1.3, gestureBias: 0.8 })
const LIVELY = /外向|活泼|热闹|直率|粘人|黏人|健谈|爱聊天|开朗|outgoing|extrovert(?:ed)?|lively|talkative|clingy|sociable/iu
const QUIET = /安静|克制|内敛|内向|寡言|傲娇|沉静|文静|reserved|introvert(?:ed)?|quiet|soft.spoken|reticent/iu
const NEGATED = /(?:不|并非|不是|并不|不太|没有|非|不喜欢|不想|不愿意|拒绝|避免|not|never|hardly|dislike|do not|don't)\s*$/iu

function signals (text, pattern) {
  const expression = new RegExp(pattern.source, pattern.flags.replace('g', '') + 'g')
  return [...String(text || '').matchAll(expression)].filter(match => !NEGATED.test(String(text).slice(Math.max(0, match.index - 12), match.index))).length
}

function growthText (input) {
  const habits = (Array.isArray(input.habits) ? input.habits : []).filter(row => row && row.active !== false && Number(row.strength) >= 0.5)
  const tastes = (Array.isArray(input.tastes) ? input.tastes : []).filter(row => {
    if (!row || row.active === false) return false
    // Match self.polarityOf: explicit like/dislike outranks the old reason
    // wording. Negative numeric legacy polarity is conservatively excluded.
    const polarity = String(row.polarity ?? '').toLowerCase()
    if (polarity === 'dislike' || Number(polarity) < 0) return false
    if (polarity === 'like') return true
    return !/不喜欢|讨厌|厌恶/u.test(String(row.reason || ''))
  })
  const persona = (Array.isArray(input.personaGrowth) ? input.personaGrowth : []).filter(row => row && row.active !== false)
  return [...habits, ...tastes, ...persona].map(row => String(row.proposed || row.desc || row.what || row.text || '')).join('\n')
}

function derive (input = {}) {
  const card = [input.persona, input.temperament].filter(value => typeof value === 'string').join('\n')
  const explicit = typeof input.temperament === 'string' ? input.temperament : ''
  const explicitOutgoing = signals(explicit, LIVELY)
  const explicitReserved = signals(explicit, QUIET)
  const outgoing = explicitOutgoing || explicitReserved ? explicitOutgoing : signals(card, LIVELY)
  const reserved = explicitOutgoing || explicitReserved ? explicitReserved : signals(card, QUIET)
  const base = outgoing > reserved ? OUTGOING : reserved > outgoing ? RESERVED : BALANCED
  const learned = growthText(input)
  // Established habits can gently change the expression style, but cannot
  // invert a card's basic temperament or override an explicit user preference.
  const quieter = signals(learned, /尊重.{0,8}安静|轻声|先听完|先倾听|quiet time|listen before|gentler tone/iu) > 0
  const warmer = signals(learned, /主动分享|分享.{0,8}小事|主动问候|share small|welcome you back/iu) > 0
  return Object.freeze({ ...base,
    proactiveScale: Number((base.proactiveScale * (quieter ? 0.95 : warmer ? 1.05 : 1)).toFixed(3)),
    freeGapScale: Number((base.freeGapScale * (quieter ? 1.05 : warmer ? 0.95 : 1)).toFixed(3)),
    gestureBias: Math.min(0.9, base.gestureBias + (quieter ? 0.05 : 0))
  })
}

function bounded (value, fallback, low, high) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(high, Math.max(low, number)) : fallback
}

function resolve (cadence, preference = {}) {
  const source = cadence && typeof cadence === 'object' ? cadence : BALANCED
  const base = {
    archetype: ['outgoing', 'reserved', 'balanced'].includes(source.archetype) ? source.archetype : 'balanced',
    proactiveScale: bounded(source.proactiveScale, 1, 0.4, 1.5),
    freeGapScale: bounded(source.freeGapScale, 1, 0.6, 2.5),
    burstScale: bounded(source.burstScale, 1, 0.4, 1.5),
    quietFloorScale: bounded(source.quietFloorScale, 1, 1, 2.5),
    gestureBias: bounded(source.gestureBias, 0.5, 0, 1)
  }
  // These are already scene-scoped, effective interactionPref projections.
  // Explicit less/more replaces the card's timing instead of being multiplied
  // by it, so an outgoing card cannot dilute "less" (or vice versa).
  if (preference.level === 'less') return Object.freeze({ ...base, proactiveScale: 0.4, freeGapScale: 2.5, burstScale: 0.5, quietFloorScale: 2.5 })
  if (preference.level === 'more') return Object.freeze({ ...base, proactiveScale: 1.4, freeGapScale: 0.6, burstScale: 1.25, quietFloorScale: 1 })
  return Object.freeze(base)
}

module.exports = { derive, resolve }
