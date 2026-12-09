'use strict'

// A new host bridge from completed digital work to attributed memory. This is
// not a claim that personal notes previously entered experienceQueue directly.
const activity = require('./activity')
const activityReturn = require('./activityReturn')
const memorySource = require('../../shared/memorySource.cjs')
const { createHash } = require('node:crypto')
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const sameWorkspace = (a, b) => typeof a === 'string' && !!a && typeof b === 'string' && !!b && memorySource.workspaceOf(a) === memorySource.workspaceOf(b)
function personalWrite (proj) { return !!proj && proj.kind === 'write' && proj.goal?.type !== 'project' && typeof proj.activityId === 'string' && !!proj.activityId && typeof proj.roleId === 'string' && !!proj.roleId && typeof proj.workspace === 'string' && !!proj.workspace }
function completedProject (proj) { return !!proj && proj.kind === 'write' && proj.goal?.type === 'project' && proj.status === 'done' && typeof proj.activityId === 'string' && !!proj.activityId && typeof proj.roleId === 'string' && !!proj.roleId && typeof proj.workspace === 'string' && !!proj.workspace }
function authority (scope) {
  const current = activity.current(scope.workspace)
  if (!current || current.roleId !== scope.roleId || !sameWorkspace(current.workspace, scope.workspace)) return null
  const proj = current.activityId === scope.activityId ? current : activity.recent({ dir: scope.workspace, limit: 400 }).filter(row => row.activityId === scope.activityId).at(-1)
  return (personalWrite(proj)||completedProject(proj)) && proj.roleId === scope.roleId && sameWorkspace(proj.workspace, scope.workspace) ? proj : null
}
function build (proj, work, discussion) {
  if (completedProject(proj)) return require('./projectWork').memoryEnvelope(proj,work,discussion)
  if (!personalWrite(proj) || !activityReturn.verified(proj) || !work?.saved || work.status !== 'done' || !discussion || discussion.binding.activityId !== proj.activityId || discussion.binding.roleId !== proj.roleId || !sameWorkspace(discussion.binding.workspace, proj.workspace)) return null
  const at = Number(proj.finishedAt)
  if (!Number.isFinite(at) || at <= 0) return null
  const bodySha256 = discussion.binding.bodySha256, revision = discussion.binding.revision
  const jobId = 'activity-work:' + proj.activityId + ':' + bodySha256 + ':' + revision
  const operation = '完成数字手记作品《' + work.artifactName + '》的保存与收尾' + (Number.isFinite(work.savedCjkChars) ? '；本次保存了' + work.savedCjkChars + '个中文字符' : '') +
    '。这项宿主操作只证明数字文件和活动阶段，不证明正文中描写的事情真实发生。'
  const records = [
    { id: 'work-operation', lane: 'operation', origin: 'host-operation', world: 'author-operation', text: operation, parents: [] },
    { id: 'work-document', lane: 'document', origin: 'authored-document', world: 'document', text: discussion.excerpt.text,
      parents: ['artifact:' + discussion.binding.artifactSha256 + ':owned-body:' + bodySha256] }
  ]
  return memorySource.create({ roleId: proj.roleId, workspace: proj.workspace, jobId, policy: 'work-only', sources: records.map(row => ({
    id: row.id, origin: row.origin, world: row.world, subject: proj.roleId, at,
    recordRef: JSON.stringify({ type: 'activity-work', activityId: proj.activityId, lane: row.lane }),
    revision: discussion.discussionSha256 + ':' + sha(row.text), text: row.text, parents: row.parents
  })) })
}
function createEnvelope (proj) {
  try {
    if (!(personalWrite(proj)||completedProject(proj)) || !activityReturn.verified(proj)) return null
    const scope = { workspace: proj.workspace, roleId: proj.roleId, activityId: proj.activityId }, actual = authority(scope)
    if (!actual || !activityReturn.verified(actual)) return null
    const work = activity.workProjection(proj), discussion = activity.workDiscussion(proj, scope)
    const actualWork = activity.workProjectionForActivity({ dir: scope.workspace, roleId: scope.roleId, activityId: scope.activityId })
    const actualDiscussion = activity.discussionForActivity({ dir: scope.workspace, roleId: scope.roleId, activityId: scope.activityId })
    if (!discussion || !actualDiscussion || discussion.discussionSha256 !== actualDiscussion.discussionSha256 || JSON.stringify(work) !== JSON.stringify(actualWork)) return null
    return build(actual, actualWork, actualDiscussion)
  } catch { return null }
}
function current (source, envelope) {
  try {
    const checked = memorySource.validate(envelope)
    if (!checked.ok || checked.envelope.policy !== 'work-only' || !source || !checked.envelope.sources.some(row => JSON.stringify(row) === JSON.stringify(source))) return false
    const ref = JSON.parse(source.recordRef)
    if (!ref || ref.type !== 'activity-work' || !['operation', 'document'].includes(ref.lane) || typeof ref.activityId !== 'string' || !ref.activityId) return false
    const scope = { roleId: checked.envelope.binding.roleId, workspace: checked.envelope.binding.workspace, activityId: ref.activityId }
    const proj = authority(scope)
    if (!proj || !activityReturn.verified(proj)) return false
    const work = activity.workProjectionForActivity({dir:scope.workspace,roleId:scope.roleId,activityId:scope.activityId})
    const discussion = activity.discussionForActivity({dir:scope.workspace,roleId:scope.roleId,activityId:scope.activityId})
    const fresh = build(proj, work, discussion)
    if (!fresh || fresh.binding.snapshotSha256 !== checked.envelope.binding.snapshotSha256) return false
    return fresh.sources.some(row => JSON.stringify(row) === JSON.stringify(source))
  } catch { return false }
}
module.exports = { createEnvelope, current }
