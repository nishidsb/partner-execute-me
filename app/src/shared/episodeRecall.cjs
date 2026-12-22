'use strict'

const source = require('./memorySource.cjs')

// The frame of a recall question is not evidence. Keep ordinary retrieval
// (including short/colloquial queries) separate from this narrower promotion.
const frame = /(?:你还|还)?记(?:不记)?得(?:吗|么)?|还记不记得|想(?:起|起来)|以前|之前|上次|当时|那次|那天|那张|那件|那个|这次|我们|你们|一起|什么|怎么|时候|后来|关于|现在|今天|昨天|明天|有没有|是不是|说过|跟我|可以|一下|提到|\b(?:you|our|the|was|were|had|have|did|can|and|that|with|about|what|when|where|remember|recall|before|last|time|together)\b/giu
function cues (query) {
  const words = new Set()
  const q = String(query || '').slice(0, 640).toLowerCase().replace(frame, ' ')
  for (const [run] of q.matchAll(/[a-z0-9]{3,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu)) {
    if (/^[a-z0-9]/.test(run)) words.add(run)
    else for (let i = 1; i < run.length && words.size < 32; i++) words.add(run.slice(i - 1, i + 1))
    if (words.size >= 32) break
  }
  return words
}

// Only a bounded, affirmative report of a joint outcome adds a new ledger
// signal. Keep the complete utterance and its user attribution in the owner.
function jointOutcome (text) {
  const raw = String(text || '').trim()
  if (raw.length > 180 || /[?？“”「」『』"<>\n]|假如|如果|假设|计划|打算|准备|听说|故事|小说|虚构|梦里|并没|没有|其实没|还没|并非|并不|不是|要是|可能|据说|好像|是不是|也许|的话|就好了|吗[。！!]?$/iu.test(raw)) return false
  return /^(?:(?:昨天|今天|上次|刚才|那天|这次|终于)[，, ]*)?(?:我们|咱们|我和你|你和我)(?:一起|一块|刚刚|终于|总算|昨天|刚才|已经|共同|成功地?){0,4}(?:完成|做完|写完|拼完|修好|画完|读完|整理好|解决|做成|搞定|找回|找出|弄丢|搞砸|错过)了[^。！？!?，,；;]{2,100}[。！!]?$/u.test(raw) ||
    /^we (?:finally |just |both |successfully ){0,3}(?:finished|fixed|completed|solved|missed|lost|built) [^.!?,;]{3,100}[.!]?$/iu.test(raw)
}

function matchCount (terms, body) {
  const text = String(body || '').toLowerCase()
  let score = 0
  for (const term of terms) {
    if (/^[a-z0-9]/.test(term) ? new RegExp('\\b' + term + '\\b').test(text) : text.includes(term)) score++
  }
  return score
}

function belongs (row, { roleId, workspace }) {
  if (row.roleId && row.roleId !== roleId) return false
  const p = row.sourceProjection || row
  for (const binding of [row.memorySource?.binding, row.sourceBinding, p.memorySource?.binding, p.sourceBinding, row.withdrawalScope]) {
    if (!binding) continue
    if (binding.roleId !== roleId || (workspace && binding.workspace !== source.workspaceOf(workspace))) return false
  }
  return true
}

function evidence (row, scope) {
  const p = row.sourceProjection
  const input = p?.memorySource ? { ...p, memorySourceRequired: row.memorySourceRequired } : row
  const checked = source.projectProposal(input, scope)
  if (!checked.ok || checked.key !== row.sourceKey || row.roleId && row.roleId !== scope.roleId) return null
  const refs = new Set(checked.projection.sourceRefs.map(r => r.source))
  return checked.projection.memorySource.sources.filter(s => refs.has(s.id))
}

// No second ledger. A withdrawn source may have been extracted under two
// categories or still occur inside a pending/recent consolidation snapshot.
function withdrawals (facts) {
  const denied = new Set()
  for (const f of facts) {
    if (!['revoked', 'superseded'].includes(f.status)) continue
    const p = f.sourceProjection?.memorySource ? f.sourceProjection : f
    const ids = new Set((Array.isArray(p.sourceRefs) ? p.sourceRefs : []).map(r => r?.source))
    if (!Array.isArray(p.memorySource?.sources)) continue
    for (const s of p.memorySource.sources) if (s?.sourceSha256 && ids.has(s.id)) denied.add(s.sourceSha256)
  }
  return (envelope, refs, parents) => {
    if (!denied.size) return false
    if (Array.isArray(parents) && parents.some(hash => denied.has(hash))) return true
    if (!Array.isArray(envelope?.sources)) return false
    const ids = Array.isArray(refs) ? new Set(refs.map(r => r?.source)) : null
    return envelope.sources.some(s => denied.has(s?.sourceSha256) && (!ids || ids.has(s.id)))
  }
}

function eligibleRows (facts) {
  const withdrawn = withdrawals(facts)
  return facts.filter(f => {
    const p = f.sourceProjection?.memorySource ? f.sourceProjection : f
    return f.revision || !withdrawn(p.memorySource, p.sourceRefs, f.withdrawalSources)
  })
}

// Only the selected, validated source may lend its words and occurrence time.
// Never promote an index keyword, a user correction, or an authored scene.
function pick (rows, query, scope, beforeAt, previousKey) {
  const terms = cues(query)
  if (!terms.size) return null
  let best = null
  for (const [index, row] of rows.entries()) {
    if (!row.id || row.revision || !row.sourceKey || !(row.at > 0 && row.at < beforeAt)) continue
    if (previousKey && previousKey !== row.sourceKey) continue
    const sources = evidence(row, scope)
    if (sources?.length !== 1) continue
    const s = sources[0]
    const user = s.origin === 'user-utterance' && s.subject === 'user' && s.world === 'user-report'
    const operation = s.origin === 'host-operation' && s.subject === scope.roleId && s.world === 'author-operation'
    if ((!user && !operation) || !(s.at > 0 && s.at < beforeAt)) continue
    if (user && /[?？“”「」『』"]|(?:假如|假设|如果|故事里|小说里|梦里|剧本|虚构|台词|计划|打算|准备|听说|将要|明天|下周|\b(?:imagine|suppose|fiction|if|plan|planning|tomorrow)\b)/iu.test(s.text)) continue
    const score = matchCount(terms, s.text)
    if (score && (!best || score > best.score || (score === best.score && s.at > best.at))) {
      best = { index, score, at: s.at, key: row.sourceKey }
    }
  }
  return best
}

module.exports = { cues, matchCount, pick, jointOutcome, withdrawals, eligibleRows, belongs }
