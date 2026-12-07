'use strict'
// 0.97.2: bounded enum/number diagnostics, never images, titles, OCR or replies.
function create () {
  let serial = 0
  const events = []
  const fields = new Set(['event', 'at', 'generation', 'segment', 'traceId', 'source', 'imageSha256', 'width', 'height', 'model', 'digest', 'profile', 'rootPid', 'threads', 'gpuLayers', 'privateJob', 'confirmed', 'activeProcesses', 'elapsedMs', 'rawScene', 'fusedScene', 'adopted', 'reason', 'scene', 'phase', 'backendStopped', 'clientCancelled', 'complete', 'promptTokens', 'outputTokens'])
  function record (event = {}) {
    const row = { seq: ++serial }
    for (const [k, v] of Object.entries(event)) if (fields.has(k) && ['string', 'number', 'boolean'].includes(typeof v)) row[k] = typeof v === 'string' ? v.slice(0, 180) : v
    events.push(row); if (events.length > 96) events.shift()
  }
  return { record, snapshot: () => ({ lastSeq: serial, events: events.map(e => ({ ...e })) }) }
}
const singleton = create()
module.exports = { create, ...singleton }
