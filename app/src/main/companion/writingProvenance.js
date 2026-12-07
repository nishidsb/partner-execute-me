'use strict'

const { createHash } = require('node:crypto')

// This records where host-supplied material came from. A hash detects a changed
// snapshot; it does not prove a document's statements or certify generated prose.
const SCHEMA = 'ryza-writing-sources-v1'
const ACTOR_DOMAINS = {
  'host-operation': ['digital-operation'],
  'host-activity': ['digital-operation'],
  'host-time': ['time'],
  'verified-observation': ['physical-observation']
}
const MAX_AGE = { 'digital-operation': 90 * 60000, time: 60000, 'physical-observation': 10 * 60000 }
const hash = text => createHash('sha256').update(text).digest('hex')
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
function sourceOf (raw, scope) {
  if (!raw || typeof raw !== 'object' || typeof raw.content !== 'string' || !raw.content.trim() || raw.content.length > 20000) throw Error('writing-source-invalid')
  const source = {
    sourceId: String(raw.sourceId || ''), kind: String(raw.kind || 'legacy-mixed'),
    subject: String(raw.subject || 'unknown'), domain: String(raw.domain || 'reported'),
    roleId: String(raw.roleId == null ? scope.roleId : raw.roleId),
    workspace: String(raw.workspace == null ? scope.workspace : raw.workspace),
    sourceAt: Number.isFinite(raw.sourceAt) && raw.sourceAt > 0 ? raw.sourceAt : null,
    content: raw.content, ref: String(raw.ref || '')
  }
  if (!source.sourceId) source.sourceId = source.kind + ':' + hash(JSON.stringify(source)).slice(0, 24)
  if (source.sourceId.length > 240 || source.kind.length > 80 || source.subject.length > 200 || source.domain.length > 80 || source.roleId.length > 200 || source.workspace.length > 2048 || source.ref.length > 4096) throw Error('writing-source-metadata-invalid')
  source.hash = hash(JSON.stringify(source))
  return source
}
function actorValid (source, scope) {
  return ACTOR_DOMAINS[source.kind]?.includes(source.domain) === true &&
    source.subject === scope.roleId && source.roleId === scope.roleId && source.workspace === scope.workspace &&
    source.sourceAt > 0 && source.sourceAt <= scope.capturedAt && scope.capturedAt - source.sourceAt <= MAX_AGE[source.domain]
}
function createBundle ({ roleId = '', workspace = '', capturedAt = Date.now(), actorEvidence = [], quotedMaterials = [] } = {}) {
  if (!Number.isFinite(capturedAt) || capturedAt <= 0 || !Array.isArray(actorEvidence) || !Array.isArray(quotedMaterials) || actorEvidence.length + quotedMaterials.length > 80) throw Error('writing-bundle-invalid')
  const scope = { roleId: String(roleId), workspace: String(workspace), capturedAt }
  const actors = actorEvidence.map(source => sourceOf(source, scope)), quotes = quotedMaterials.map(source => sourceOf(source, scope))
  if (actors.some(source => !actorValid(source, scope))) throw Error('writing-actor-source-invalid')
  const all = [...actors, ...quotes]
  if (all.reduce((size, source) => size + source.content.length, 0) > 32000) throw Error('writing-source-overflow')
  if (new Set(all.map(source => source.sourceId)).size !== all.length) throw Error('writing-source-id-conflict')
  const bundle = { schema: SCHEMA, ...scope, actorEvidence: actors, quotedMaterials: quotes }
  return freeze({ ...bundle, bundleSha256: hash(JSON.stringify(bundle)) })
}
function read (value, { roleId, workspace } = {}) {
  let parsed = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { return { ok: false, reason: value.trimStart().startsWith('{') ? 'writing-source-integrity' : 'legacy-untyped-evidence' } }
  }
  if (!parsed || parsed.schema !== SCHEMA) return { ok: false, reason: parsed && typeof parsed === 'object' ? 'writing-source-integrity' : 'legacy-untyped-evidence' }
  try {
    const fresh = createBundle(parsed)
    if (JSON.stringify(fresh) !== JSON.stringify(parsed)) return { ok: false, reason: 'writing-source-integrity' }
    if ((roleId !== undefined && fresh.roleId !== String(roleId)) || (workspace !== undefined && fresh.workspace !== String(workspace))) return { ok: false, reason: 'writing-source-scope' }
    return { ok: true, bundle: fresh }
  } catch { return { ok: false, reason: 'writing-source-integrity' } }
}
function serialize (bundle) {
  const checked = read(bundle)
  if (!checked.ok) throw Error(checked.reason)
  return JSON.stringify(checked.bundle)
}
function render (bundle) {
  const checked = read(bundle)
  if (!checked.ok) return ''
  const b = checked.bundle
  const line = source => '[' + source.kind + ' / ' + source.subject + ' / ' + source.domain + ' / ' + (source.sourceAt ? new Date(source.sourceAt).toISOString() : '原时间不明') + ' / ' + source.sourceId + ']\n' + source.content
  return '【冻结来源包 ' + b.bundleSha256 + '】\n【作者已核实的操作、时间或观察，只支持各自领域】\n' +
    (b.actorEvidence.map(line).join('\n') || '无') + '\n【引用材料：只证明原话或原文，不证明作者亲历；虚构内容仍属虚构】\n' +
    (b.quotedMaterials.map(line).join('\n') || '无')
}
function legacyBundle (text, scope) {
  return createBundle({ ...scope, quotedMaterials: String(text || '').trim() ? [{ kind: 'legacy-mixed', subject: 'unknown', domain: 'reported', sourceAt: 0, content: String(text) }] : [] })
}

module.exports = { createBundle, read, serialize, render, legacyBundle, SCHEMA }
