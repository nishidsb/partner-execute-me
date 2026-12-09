'use strict'
const crypto = require('node:crypto')
const path = require('node:path')
const { speechText } = require('../../shared/reply-text')
const { splitSpeechScript } = require('../../shared/speech-script')
const unitKey = text => String(text || '').replace(/\s+/g, ' ').trim()
const proofs = new WeakSet()
const canonical = text => String(text || '').replace(/⟦act:[^⟧]*⟧/g, ' ').replace(/\s+/g, ' ').trim()
const workspace = value => process.platform === 'win32' ? path.resolve(String(value || '')).toLowerCase() : path.resolve(String(value || ''))
const hash = text => crypto.createHash('sha256').update(canonical(text)).digest('hex')
const same = (a, b) => !!a && !!b && a.roleId === b.roleId && workspace(a.workspace) === workspace(b.workspace) && a.generation === b.generation && a.userEpoch === b.userEpoch && a.waitingGeneration === b.waitingGeneration && a.replyEpoch === b.replyEpoch
function attest (value) { const proof = Object.freeze(value); proofs.add(proof); return proof }
function validProof (value) { return !!value && proofs.has(value) }
function petProof (text, receipt, scope, now = Date.now()) {
  if (!scope?.workspace || !scope.roleId || !Number.isSafeInteger(receipt?.seq) || receipt.seq <= 0 || !(receipt.displayed === true || receipt.playbackStarted === true)) return null
  return attest({ ...scope, receiptId: 'pet:' + receipt.seq + ':' + hash(text), confirmedAt: now, textHash: hash(text), phase: receipt.displayed ? 'displayed' : 'playback-started' })
}
function create ({ current, classify, confirm, now = Date.now, nonce = crypto.randomUUID, canReceive = () => true, windowMs = () => 180000, capacity = 32 } = {}) {
  const entries = new Map()
  const fields = ['version', 'token', 'seq', 'turnId', 'roleId', 'workspace', 'generation', 'contentHash']
  function prune () { for (const [key, row] of entries) if (row.expiresAt <= now() || !same(row.scope, current())) entries.delete(key) }
  function register ({ scope, content, senders = [], finalized = false } = {}) {
    prune()
    if (!finalized || !same(scope, current()) || !scope.roleId || !scope.workspace || !Number.isSafeInteger(scope.seq) || scope.seq <= 0 || !scope.turnId || !content || content.length > 32000 || classify(content) !== 'ask' || !senders.length) return null
    const ticket = Object.freeze({ version: 1, token: nonce(), seq: scope.seq, turnId: scope.turnId, roleId: scope.roleId, workspace: scope.workspace, generation: scope.generation, contentHash: hash(content) })
    const owners = senders.filter(s => s && !s.isDestroyed()).map(sender => ({ sender, url: sender.getURL() }))
    if (!owners.length) return null
    while (entries.size >= capacity) entries.delete(entries.keys().next().value)
    // Derive the finite speech forms only from this trusted finalized body.
    // The complete paragraph and its existing speech-script units share the
    // same cleaning as the renderer; raw content/hash remain the authority.
    const spoken = speechText(content)
    const speechUnits = new Set([canonical(spoken), ...splitSpeechScript(spoken).map(unit => canonical(unit.say))]
      .filter(unit => unit && classify(unit) === 'ask'))
    entries.set(ticket.token, { ticket, scope: { ...scope }, content, speechUnits, owners, expiresAt: now() + Math.max(0, windowMs()), confirmed: false })
    return ticket
  }
  function acknowledge (event, payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { accepted: false, reason: 'malformed-receipt' }
    prune()
    const row = entries.get(payload.token), sender = event?.sender
    if (!row || !fields.every(key => payload[key] === row.ticket[key]) || !['displayed', 'playback-started'].includes(payload.phase)) return { accepted: false, reason: 'unknown-or-mismatched-receipt' }
    const owner = row.owners.find(o => o.sender === sender)
    if (!owner || sender.isDestroyed() || sender.getURL() !== owner.url || !canReceive(sender, payload.phase)) return { accepted: false, reason: 'stale-sender' }
    if (payload.phase === 'playback-started') {
      if (typeof payload.unitText !== 'string' || payload.unitText.length > 32000) return { accepted: false, reason: 'not-question-unit' }
      const unit = unitKey(payload.unitText)
      // Never clean or reinterpret arbitrary renderer text into evidence.
      // A preceding, unrelated, rewritten or removed-code unit is not allowed.
      if (!unit || !row.speechUnits.has(unit) || classify(unit) !== 'ask') return { accepted: false, reason: 'not-question-unit' }
    }
    if (row.confirmed) return { accepted: true, duplicate: true }
    const proof = attest({ ...row.scope, receiptId: row.ticket.token, textHash: hash(row.content), confirmedAt: now(), phase: payload.phase })
    if (confirm(row.content, proof) !== true) return { accepted: false, reason: 'waiting-not-committed' }
    row.confirmed = true
    return { accepted: true, duplicate: false }
  }
  return { register, acknowledge, invalidate: () => entries.clear(), size: () => { prune(); return entries.size } }
}
module.exports = { create, validProof, petProof, canonical, hash, workspace }
