'use strict'

// Local pc_impression protocol. The existing Markdown remains source authority;
// the existing companion ledger owns prepared/applied receipts and derivatives.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const TITLE = '# 她记下的他（她自己的观察，不是数据）'
const MARK = '<!-- ryza-impression-v1:'
const sha = value => crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex')
const rawHash = raw => raw === null ? 'missing' : sha(raw)
const fail = reason => Object.assign(new Error(reason), { code: reason })
function scope(roleId, workspace) {
  if (typeof roleId !== 'string' || !roleId || roleId === '.' || roleId === '..' || /[\\/]/.test(roleId) || typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw fail('profile-scope-invalid')
  return { roleId, workspace: path.resolve(workspace) }
}
function validSource(s, binding, text) {
  return !!(s && s.schema === 1 && typeof s.id === 'string' && /^[\w-]{16,80}$/.test(s.id) && s.version === 1 &&
    s.roleId === binding.roleId && s.workspace === binding.workspace && /^[a-f0-9]{64}$/.test(s.textSha256) &&
    (text === undefined || sha(text) === s.textSha256))
}
function sameSource(a, b) { return !!(a && b && a.id === b.id && a.version === b.version && a.roleId === b.roleId && a.workspace === b.workspace && a.textSha256 === b.textSha256) }
function readRaw(file) {
  try { return fs.readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw fail('profile-read-unconfirmed') }
}
function document(raw, binding) {
  const items = []; let meta = null
  if (raw !== null && (typeof raw !== 'string' || Buffer.byteLength(raw) > 262144)) throw fail('profile-document-invalid')
  for (const line of String(raw || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    if (line.startsWith(MARK)) {
      if (meta || !line.endsWith(' -->')) throw fail('profile-source-metadata-invalid')
      try { meta = JSON.parse(Buffer.from(line.slice(MARK.length, -4), 'base64url').toString('utf8')) } catch { throw fail('profile-source-metadata-invalid') }
    } else {
      const match = /^-\s*\[(\d{4}-\d{2}-\d{2})\]\s*(.+)$/.exec(line)
      if (match) items.push({ date: match[1], text: match[2].trim() })
      else if (!/^(?:#|>)/.test(line)) throw fail('profile-document-invalid')
    }
  }
  if (meta) {
    if (meta.schema !== 1 || meta.roleId !== binding.roleId || meta.workspace !== binding.workspace || !Array.isArray(meta.sources) || meta.sources.length !== items.length || !Number.isSafeInteger(meta.revision) || meta.revision < 1 || typeof meta.operationId !== 'string') throw fail('profile-source-metadata-invalid')
    const seen = new Set()
    items.forEach((item, i) => {
      const source = meta.sources[i]
      if (source !== null && (!validSource(source, binding, item.text) || seen.has(source.id))) throw fail('profile-source-metadata-invalid')
      if (source) seen.add(source.id)
      item.source = source
    })
  } else items.forEach(item => { item.source = null })
  return { items, meta }
}
function serialize(items, meta) {
  return [TITLE, '', MARK + Buffer.from(JSON.stringify(meta)).toString('base64url') + ' -->', '', ...items.map(item => '- [' + item.date + '] ' + item.text)].join('\n') + '\n'
}
function normalize(entry) {
  return { note: String(entry.note || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200), remove: String(entry.remove || '').trim().toLowerCase() }
}
function validatePlan(plan) {
  try {
    const binding = scope(plan.roleId, plan.workspace)
    if (plan.schema !== 1 || !/^[\w-]{16,80}$/.test(plan.id) || !/^[a-f0-9]{64}$/.test(plan.requestKey) || !Array.isArray(plan.addedSources) || plan.addedSources.length > 1 || !Array.isArray(plan.removedSources) || !plan.result || rawHash(plan.beforeRaw) !== plan.beforeHash || sha(plan.nextRaw) !== plan.afterHash) return false
    const next = document(plan.nextRaw, binding), before = document(plan.beforeRaw, binding)
    if (next.meta?.operationId !== plan.id || next.meta.revision !== (before.meta?.revision || 0) + 1 || plan.result.added !== !!plan.addedSources.length || plan.result.removed !== plan.removedSources.length || plan.result.total !== next.items.length) return false
    if (!plan.addedSources.every(s => validSource(s, binding, plan.addedText) && next.items.some(i => sameSource(i.source, s) && i.text === plan.addedText))) return false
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
function apply({ file, workspace, roleId, entry, memory, isCurrent, max = 40 }) {
  let operationId = null
  try {
    const binding = scope(roleId, workspace), request = normalize(entry), requestKey = sha(request)
    if (typeof isCurrent !== 'function' || !isCurrent()) throw fail('profile-scope-stale')
    if (!request.note && !request.remove) throw fail('profile-empty-change')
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
      return { ok: true, ...plan.result, operationId: plan.id }
    }
    if (pending) {
      const recovered = finish(pending.plan)
      if (pending.plan.requestKey === requestKey) return { ...recovered, recovered: true }
      state = memory.profileState(roleId, binding.workspace)
      if (!state.ok) throw fail(state.reason)
    }
    const raw = readRaw(file), parsed = document(raw, binding)
    const previous = [...state.operations].reverse().find(op => op.state === 'applied' && op.plan.requestKey === requestKey && op.plan.afterHash === rawHash(raw))
    if (previous) return { ok: true, ...previous.plan.result, operationId: previous.plan.id, duplicate: true }
    const removed = parsed.items.filter(item => request.remove && (item.text + ' ' + item.date).toLowerCase().includes(request.remove))
    if (removed.some(item => !item.source)) throw fail('legacy-source-ambiguous')
    let items = parsed.items.filter(item => !removed.includes(item))
    const added = !!(request.note && !items.some(item => item.text.toLowerCase() === request.note.toLowerCase()))
    if (!added && !removed.length) return { ok: true, added: false, removed: 0, folded: 0, total: items.length }
    operationId = crypto.randomUUID()
    const addedSources = []
    if (added) {
      const source = { schema: 1, id: crypto.randomUUID(), version: 1, ...binding, textSha256: sha(request.note) }
      addedSources.push(source)
      const d = new Date(), date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
      items.push({ date, text: request.note, source })
    }
    const folded = Math.max(0, items.length - max)
    if (folded) items = items.slice(folded)
    const nextRaw = serialize(items, { schema: 1, ...binding, revision: (parsed.meta?.revision || 0) + 1, operationId, sources: items.map(item => item.source) })
    const plan = { schema: 1, id: operationId, ...binding, requestKey, beforeRaw: raw, beforeHash: rawHash(raw), nextRaw, afterHash: sha(nextRaw),
      addedSources, removedSources: removed.map(item => item.source), addedText: added ? request.note : '',
      result: { added, removed: removed.length, folded, total: items.length } }
    const prepared = memory.profilePrepare(roleId, plan, () => isCurrent() && rawHash(readRaw(file)) === plan.beforeHash)
    if (!prepared.ok) throw fail(prepared.reason)
    return finish(plan)
  } catch (e) {
    return { ok: false, error: e.code || e.message || 'profile-write-unconfirmed', operationId, committed: false, message: '印象更新未确认，未宣称已全部删除或记住；请核对来源后重试。' }
  }
}
module.exports = { MARK, sha, rawHash, scope, validSource, sameSource, readRaw, document, validatePlan, apply }
