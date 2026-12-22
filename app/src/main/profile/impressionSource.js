'use strict'

// Local pc_impression protocol. The existing Markdown remains source authority;
// the existing companion ledger owns prepared/applied receipts and derivatives.
// Schema 2 adds host-granted evidence kinds (explicit / temporary / inferred);
// schema 1 sources stay readable as legacy evidence and are never promoted.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const TITLE = '# 她记下的他（她自己的观察，不是数据）'
const MARK_V1 = '<!-- ryza-impression-v1:'
const MARK_V2 = '<!-- ryza-impression-v2:'
const MARK = MARK_V2
const MARKS = [MARK_V1, MARK_V2]
const KINDS = ['explicit', 'inferred', 'temporary']
const TEMPORARY_TTL_MS = 6 * 60 * 60 * 1000
const sha = value => crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex')
const rawHash = raw => raw === null ? 'missing' : sha(raw)
const fail = reason => Object.assign(new Error(reason), { code: reason })
const isHex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const isTime = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
function scope(roleId, workspace) {
  if (typeof roleId !== 'string' || !roleId || roleId === '.' || roleId === '..' || /[\\/]/.test(roleId) || typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw fail('profile-scope-invalid')
  return { roleId, workspace: path.resolve(workspace) }
}
function validSource(s, binding, text) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false
  const basic = typeof s.id === 'string' && /^[\w-]{16,80}$/.test(s.id) && s.version === 1 &&
    s.roleId === binding.roleId && s.workspace === binding.workspace && isHex64(s.textSha256) &&
    (text === undefined || sha(text) === s.textSha256)
  if (!basic) return false
  // Schema 1 is the existing legacy source format: readable, never explicit.
  if (s.schema === 1) return true
  if (s.schema !== 2 || Object.keys(s).length !== 7) return false
  const e = s.evidence
  if (!e || typeof e !== 'object' || Array.isArray(e) || !KINDS.includes(e.kind) || !isTime(e.observedAt)) return false
  if (e.kind === 'inferred') return Object.keys(e).length === 3 && e.origin === binding.roleId
  if (!isHex64(e.turnSha256) || !isHex64(e.quoteSha256)) return false
  if (e.kind === 'explicit') return Object.keys(e).length === 4
  return isTime(e.expiresAt) && e.expiresAt === e.observedAt + TEMPORARY_TTL_MS && Object.keys(e).length === 5
}
function sameSource(a, b) { return !!(a && b && a.schema === b.schema && a.id === b.id && a.version === b.version && a.roleId === b.roleId && a.workspace === b.workspace && a.textSha256 === b.textSha256) }
function readRaw(file) {
  try { return fs.readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw fail('profile-read-unconfirmed') }
}
function document(raw, binding) {
  const items = []; let meta = null, version = null
  if (raw !== null && (typeof raw !== 'string' || Buffer.byteLength(raw) > 262144)) throw fail('profile-document-invalid')
  for (const line of String(raw || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const mark = MARKS.find(m => line.startsWith(m))
    if (mark) {
      if (meta || !line.endsWith(' -->')) throw fail('profile-source-metadata-invalid')
      const expected = mark === MARK_V2 ? 2 : 1
      try { meta = JSON.parse(Buffer.from(line.slice(mark.length, -4), 'base64url').toString('utf8')) } catch { throw fail('profile-source-metadata-invalid') }
      if (!meta || typeof meta !== 'object' || meta.schema !== expected) throw fail('profile-source-metadata-invalid')
      version = expected
    } else {
      const match = /^-\s*\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/.exec(line)
      if (match) items.push({ date: match[1], text: match[2].trim() })
      else if (!/^(?:#|>)/.test(line)) throw fail('profile-document-invalid')
    }
  }
  if (meta) {
    if (meta.roleId !== binding.roleId || meta.workspace !== binding.workspace || !Array.isArray(meta.sources) || meta.sources.length !== items.length || !Number.isSafeInteger(meta.revision) || meta.revision < 1 || typeof meta.operationId !== 'string') throw fail('profile-source-metadata-invalid')
    const seen = new Set()
    items.forEach((item, i) => {
      const source = meta.sources[i]
      if (source === null) { item.source = null; return }
      if (!validSource(source, binding, item.text) || seen.has(source.id)) throw fail('profile-source-metadata-invalid')
      // A v1 document can only carry v1 sources. A v2 document may keep old v1
      // sources alongside typed v2 sources; those old ones stay legacy.
      if (version === 1 && source.schema !== 1) throw fail('profile-source-metadata-invalid')
      seen.add(source.id)
      item.source = source
    })
  } else items.forEach(item => { item.source = null })
  return { items, meta, version }
}
function serialize(items, meta, mark = MARK_V2) {
  return [TITLE, '', mark + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->', '', ...items.map(item => '- [' + item.date + '] ' + item.text)].join('\n') + '\n'
}
function normalize(entry) {
  return { note: String(entry.note || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200), remove: String(entry.remove || '').trim().toLowerCase() }
}
function validProvenance(p, binding) {
  return !!(p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length === 5 &&
    p.v === 1 && p.roleId === binding.roleId && typeof p.turnText === 'string' && p.turnText.length > 0 &&
    isTime(p.observedAt) && isHex64(p.turnSha256) && sha(p.turnText) === p.turnSha256)
}
// Model args only propose kind+quote. The grant comes from the host turn token
// resolved outside model reach; a quote must be an exact substring of that turn.
function grantEvidence(entry, request, binding, provenance, now) {
  const inferred = (requestedKind, downgraded, downgradeReason) => ({ requestedKind, grantedKind: 'inferred', downgraded, downgradeReason,
    evidence: { kind: 'inferred', origin: binding.roleId, observedAt: now } })
  if (entry.kind === undefined || entry.kind === null || entry.kind === '') return inferred('inferred', false, null)
  if (typeof entry.kind !== 'string') return inferred('invalid', true, 'kind-unsupported')
  const requestedKind = entry.kind.trim().toLowerCase()
  if (!KINDS.includes(requestedKind)) return inferred(String(entry.kind).trim().slice(0, 24) || 'invalid', true, 'kind-unsupported')
  if (requestedKind === 'inferred') return inferred('inferred', false, null)
  if (!validProvenance(provenance, binding)) return inferred(requestedKind, true, 'provenance-unverified')
  const quote = entry.quote
  if (typeof quote !== 'string' || quote.trim().length === 0 || !provenance.turnText.includes(quote)) return inferred(requestedKind, true, 'quote-unverified')
  const observedAt = provenance.observedAt
  if (requestedKind === 'explicit') return { requestedKind, grantedKind: 'explicit', downgraded: false, downgradeReason: null,
    evidence: { kind: 'explicit', turnSha256: provenance.turnSha256, quoteSha256: sha(quote), observedAt } }
  const expiresAt = observedAt + TEMPORARY_TTL_MS
  if (!isTime(expiresAt)) return inferred(requestedKind, true, 'temporary-time-invalid')
  return { requestedKind, grantedKind: 'temporary', downgraded: false, downgradeReason: null,
    evidence: { kind: 'temporary', turnSha256: provenance.turnSha256, quoteSha256: sha(quote), observedAt, expiresAt } }
}
function validatePlan(plan) {
  try {
    const binding = scope(plan.roleId, plan.workspace)
    if (!/^[\w-]{16,80}$/.test(plan.id) || !isHex64(plan.requestKey) || !Array.isArray(plan.addedSources) || plan.addedSources.length > 1 || !Array.isArray(plan.removedSources) || !plan.result || rawHash(plan.beforeRaw) !== plan.beforeHash || sha(plan.nextRaw) !== plan.afterHash) return false
    const next = document(plan.nextRaw, binding), before = document(plan.beforeRaw, binding)
    if (plan.schema === 1) {
      if (next.meta?.schema !== 1 || next.meta.operationId !== plan.id || next.meta.revision !== (before.meta?.revision || 0) + 1 || plan.result.added !== !!plan.addedSources.length || plan.result.removed !== plan.removedSources.length || plan.result.total !== next.items.length) return false
      if (!plan.addedSources.every(s => validSource(s, binding, plan.addedText) && next.items.some(i => sameSource(i.source, s) && i.text === plan.addedText))) return false
      if (!plan.removedSources.every(s => validSource(s, binding) && before.items.some(i => sameSource(i.source, s)) && !next.items.some(i => sameSource(i.source, s)))) return false
      return true
    }
    if (plan.schema !== 2) return false
    if (next.meta?.schema !== 2 || next.meta.operationId !== plan.id || next.meta.revision !== (before.meta?.revision || 0) + 1 || plan.result.added !== !!plan.addedSources.length || plan.result.removed !== plan.removedSources.length || plan.result.total !== next.items.length) return false
    if (!plan.addedSources.every(s => s.schema === 2 && validSource(s, binding, plan.addedText) && next.items.some(i => sameSource(i.source, s) && i.text === plan.addedText))) return false
    if (plan.addedSources.length) {
      const e = plan.evidence
      if (!e || typeof e !== 'object' || typeof e.requestedKind !== 'string' || !KINDS.includes(e.grantedKind) || typeof e.downgraded !== 'boolean') return false
      if (e.grantedKind === 'explicit' && e.downgraded) return false
      if (e.grantedKind !== 'inferred' && e.downgraded) return false
      if (plan.addedSources[0].evidence.kind !== e.grantedKind) return false
      if (e.grantedKind === 'inferred' && e.requestedKind !== 'inferred' && !e.downgraded) return false
    } else if (plan.evidence !== null) return false
    if (!plan.removedSources.every(s => validSource(s, binding) && before.items.some(i => sameSource(i.source, s)) && !next.items.some(i => sameSource(i.source, s)))) return false
    return true
  } catch { return false }
}
function commit(file, plan, isCurrent) {
  if (!isCurrent() || rawHash(readRaw(file)) !== plan.beforeHash) throw fail('profile-commit-conflict')
  const temp = file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp'
  let fd = null
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temp, plan.nextRaw, { encoding: 'utf8', flag: 'wx' })
    fd = fs.openSync(temp, 'r+'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null
    if (fs.readFileSync(temp, 'utf8') !== plan.nextRaw) throw fail('profile-temp-readback-failed')
    if (!isCurrent() || rawHash(readRaw(file)) !== plan.beforeHash) throw fail('profile-commit-conflict')
    fs.renameSync(temp, file)
    if (readRaw(file) !== plan.nextRaw) throw fail('profile-readback-failed')
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch {} }
    try { fs.unlinkSync(temp) } catch {}
  }
}
const evidenceOf = plan => plan && plan.evidence ? { requestedKind: plan.evidence.requestedKind, grantedKind: plan.evidence.grantedKind, downgraded: plan.evidence.downgraded, downgradeReason: plan.evidence.downgradeReason } : {}
function apply({ file, workspace, roleId, entry, memory, isCurrent, max = 40, provenance = null, now } = {}) {
  let operationId = null, proposal = null
  try {
    const binding = scope(roleId, workspace), request = normalize(entry), requestKey = sha(request)
    if (typeof isCurrent !== 'function' || !isCurrent()) throw fail('profile-scope-stale')
    if (!request.note && !request.remove) throw fail('profile-empty-change')
    const clock = isTime(now) ? now : Date.now()
    proposal = grantEvidence(entry, request, binding, provenance === undefined ? null : provenance, clock)
    // Replacing an old observation is a correction: only a verified explicit
    // statement from the current real user turn may remove and write together.
    if (request.remove && request.note && !(proposal.grantedKind === 'explicit' && !proposal.downgraded)) throw fail('correction-requires-verified-explicit')
    let state = memory.profileState(roleId, binding.workspace)
    if (!state.ok) throw fail(state.reason)
    const pending = state.operations.find(op => op.state === 'prepared')
    function finish(plan) {
      operationId = plan.id
      if (!validatePlan(plan) || !isCurrent()) throw fail('profile-operation-invalid-or-stale')
      let actual = rawHash(readRaw(file))
      if (actual === plan.beforeHash) {
        try { commit(file, plan, isCurrent) } catch (error) {
          // Abort only if the source is provably untouched. Reload the ledger
          // rather than restoring its old whole-file preimage over newer work.
          try { if (isCurrent() && rawHash(readRaw(file)) === plan.beforeHash) memory.profileAbort(roleId, plan.id, () => isCurrent() && rawHash(readRaw(file)) === plan.beforeHash) } catch {}
          throw error
        }
        actual = rawHash(readRaw(file))
      }
      if (actual !== plan.afterHash || !isCurrent()) throw fail('profile-commit-conflict')
      const settled = memory.profileFinish(roleId, plan.id, () => isCurrent() && rawHash(readRaw(file)) === plan.afterHash)
      if (!settled.ok) throw fail(settled.reason)
      if (!isCurrent() || rawHash(readRaw(file)) !== plan.afterHash) throw fail('profile-final-receipt-unconfirmed')
      return { ok: true, ...plan.result, operationId: plan.id, ...evidenceOf(plan), recordedKind: plan.addedSources.length ? plan.evidence.grantedKind : null }
    }
    if (pending) {
      const recovered = finish(pending.plan)
      if (pending.plan.requestKey === requestKey) return { ...recovered, recovered: true }
      state = memory.profileState(roleId, binding.workspace)
      if (!state.ok) throw fail(state.reason)
    }
    const raw = readRaw(file), parsed = document(raw, binding)
    const previous = [...state.operations].reverse().find(op => op.state === 'applied' && op.plan.requestKey === requestKey && op.plan.afterHash === rawHash(raw))
    if (previous) return { ok: true, ...previous.plan.result, operationId: previous.plan.id, ...evidenceOf(previous.plan), recordedKind: previous.plan.addedSources.length && previous.plan.evidence ? previous.plan.evidence.grantedKind : null, duplicate: true }
    const removed = parsed.items.filter(item => request.remove && (item.text + ' ' + item.date).toLowerCase().includes(request.remove))
    if (removed.some(item => !item.source)) throw fail('legacy-source-ambiguous')
    let items = parsed.items.filter(item => !removed.includes(item))
    const added = !!(request.note && !items.some(item => item.text.toLowerCase() === request.note.toLowerCase()))
    if (!added && !removed.length) {
      // Same text already present: never mint a second source and never
      // upgrade an existing inferred/legacy row just because this attempt
      // carried a verified-looking kind.
      const existing = request.note ? items.find(item => item.text.toLowerCase() === request.note.toLowerCase()) : null
      const recordedKind = existing && existing.source ? (existing.source.schema === 2 ? existing.source.evidence.kind : 'legacy') : null
      return { ok: true, added: false, removed: 0, folded: 0, total: items.length, ...evidenceOf({ evidence: request.note ? proposal : null }), recordedKind }
    }
    operationId = crypto.randomUUID()
    const addedSources = []
    if (added) {
      const source = { schema: 2, id: crypto.randomUUID(), version: 1, ...binding, textSha256: sha(request.note), evidence: { ...proposal.evidence } }
      addedSources.push(source)
      const d = new Date(clock), date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
      items.push({ date, text: request.note, source })
    }
    const folded = Math.max(0, items.length - max)
    if (folded) items = items.slice(folded)
    // New writes always use MARK v2 / meta schema 2. Existing v1 sources stay
    // untouched inside the sources array and remain legacy evidence.
    const nextRaw = serialize(items, { schema: 2, ...binding, revision: (parsed.meta?.revision || 0) + 1, operationId, sources: items.map(item => item.source) }, MARK_V2)
    const plan = { schema: 2, id: operationId, ...binding, requestKey, beforeRaw: raw, beforeHash: rawHash(raw), nextRaw, afterHash: sha(nextRaw),
      addedSources, removedSources: removed.map(item => item.source), addedText: added ? request.note : '',
      evidence: added ? { requestedKind: proposal.requestedKind, grantedKind: proposal.grantedKind, downgraded: proposal.downgraded, downgradeReason: proposal.downgradeReason } : null,
      result: { added, removed: removed.length, folded, total: items.length } }
    const prepared = memory.profilePrepare(roleId, plan, () => isCurrent() && rawHash(readRaw(file)) === plan.beforeHash)
    if (!prepared.ok) throw fail(prepared.reason)
    return finish(plan)
  } catch (e) {
    return { ok: false, error: e.code || e.message || 'profile-write-unconfirmed', operationId, committed: false,
      ...(proposal ? evidenceOf({ evidence: proposal }) : {}),
      message: e.code === 'correction-requires-verified-explicit'
        ? '更正旧印象需要对方这条消息里能逐字核对的原话；本次没有改动旧印象或账本。'
        : '印象更新未确认，未宣称已全部删除或记住；请核对来源后重试。' }
  }
}
module.exports = { MARK, MARK_V1, MARK_V2, MARKS, KINDS, TEMPORARY_TTL_MS, sha, rawHash, scope, validSource, sameSource, readRaw, document, validatePlan, grantEvidence, apply }
