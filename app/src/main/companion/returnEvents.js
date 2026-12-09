'use strict'
// Production boundary shared by the host and acceptance replay. No independent presence ledger.
const missing = require('./missing')
function create (o) {
  const get = o.getFacts
  let departureId = ''
  const identity = () => { const f = get(); return { roleId: f.roleId || '', workspace: f.workspace || '' } }
  return missing.create({ ...o, presence: () => get().returnSignal || 'unknown', evidence: get,
    onLeave: evt => {
      const f = get(), e = f.leaveEvidence
      if (!e || f.returnSignal !== 'away') return
      departureId = e.id
      if (o.onLeave) o.onLeave({ ...evt, eventId: e.id, source: e.source, grade: e.grade, expiresAt: e.expiresAt, ...identity() })
    },
    onBack: evt => {
      const f = get(), e = f.leaveEvidence
      if (!e || e.status !== 'returned' || (departureId && e.id !== departureId) || f.sleeping) return
      if (o.onBack) o.onBack({ ...evt, eventId: e.id, source: e.returnSource, grade: 'confirmed', ...identity() })
      departureId = ''
    }
  })
}
function raiseBack (expression, evt, act) {
  const ev = [
    { label: '他离开了', value: expression.durText(evt.awayMs), at: evt.awayAt, source: '已确认离开事件:' + evt.eventId },
    { label: '他回来了', value: '', at: evt.backAt, source: evt.source || '确认返回' }
  ]
  if (act) ev.push(act)
  return expression.raise({ id: 'back:' + evt.eventId, kind: 'back', sourceAt: evt.backAt, evidence: ev,
    roleId: evt.roleId || '', workspace: evt.workspace || '', dir: evt.workspace || undefined,
    data: { awayMs: evt.awayMs, awayAt: evt.awayAt, sourceEventId: evt.eventId, grade: evt.grade,
      actAgeMs: act ? Math.max(0, evt.backAt - act.at) : 0 } })
}
function cancel (expression, why = 'user-spoke') { return expression.dropKind({ kind: 'back', why }) }
module.exports = { create, raiseBack, cancel }
