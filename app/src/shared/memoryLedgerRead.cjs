'use strict'

// Shared read receipts for the two existing ledgers. No cache, third store,
// repair write or model interpretation: unavailable authority is not empty.
const fs = require('node:fs')
const rows = value => Array.isArray(value) && value.every(row => row && typeof row === 'object' && !Array.isArray(row))
const empty = ledger => ledger === 'core' ? { facts: [], pending: [], recent: [] } : { events: [], seq: 0 }

function readLedger (file, ledger) {
  if (!['core', 'companion'].includes(ledger)) throw new TypeError('Unknown memory ledger kind')
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    return error && error.code === 'ENOENT'
      ? { ok: true, state: 'missing', ledger, data: empty(ledger) }
      : { ok: false, state: 'unreadable', ledger, reason: 'read-failed', errorCode: String(error && error.code || 'UNKNOWN') }
  }
  let raw
  try { raw = JSON.parse(text) } catch { return { ok: false, state: 'unreadable', ledger, reason: 'json-invalid' } }
  if (ledger === 'core') {
    if (rows(raw)) return { ok: true, state: 'legacy', ledger, data: { facts: raw, pending: [], recent: [] } }
    if (raw && typeof raw === 'object' && rows(raw.facts) &&
        (raw.pending === undefined || rows(raw.pending)) && (raw.recent === undefined || rows(raw.recent))) {
      return { ok: true, state: 'ready', ledger, data: { facts: raw.facts, pending: raw.pending || [], recent: raw.recent || [] } }
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && rows(raw.events) &&
      (raw.seq == null || (Number.isSafeInteger(raw.seq) && raw.seq >= 0))) {
    return { ok: true, state: 'ready', ledger, data: raw }
  }
  return { ok: false, state: 'unreadable', ledger, reason: 'ledger-invalid' }
}

function requireReadable (receipt) {
  if (receipt && receipt.ok) return receipt.data
  const error = new Error('记忆账本暂不可读，当前约定未能核对，请稍后重试（' +
    String(receipt && receipt.ledger || 'unknown') + '/' + String(receipt && receipt.reason || 'read-failed') + '）')
  Object.assign(error, { code: 'MEMORY_LEDGER_UNREADABLE', retryable: true,
    ledger: receipt && receipt.ledger, reason: receipt && receipt.reason, readCode: receipt && receipt.errorCode })
  throw error
}

module.exports = { readLedger, requireReadable }
