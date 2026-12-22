'use strict'

// A short-lived reference to a topic that reached the user. Never replay an
// old utterance as a query or an instruction. The activity owner supplies facts.
const TTL_MS = 10 * 60 * 1000
const RETURN = /^(?:好[的啊]?[,， ]*)?(?:我们|咱们)?(?:还是)?(?:接着|继续|回到|说回|聊回)(?:说说?|聊聊?|谈谈?|讲讲?)?(?:刚才|刚刚|之前|先前|原来)(?:没[说聊讲]完的|[说聊讲]的|那个|那件|那段|的)?(?:话题|事情|事|内容|部分)?(?:接着|继续)?(?:说说?|聊聊?|讲讲?|谈谈?)?(?:吧|呢|呀|啊)?[。！？.!?~～]*$/u
const DROP = /(?:不想再?|先不|不再|不用再?|别再?|不要再?|停止|算了|不)(?:继续|接着)?(?:说|谈|提|聊|讲|听|讨论)|换(?:个|一个)?话题|聊点别的|(?:先|就此)(?:放下|放一放|搁置|打住|到这)|到此为止|^(?:算了|打住|不继续了|先这样)[吧了。.!！]*$/u
const ASIDE = /^(?:顺便|顺带|插(?:一)?句|打断一下|先问|另外问|对了[,，])|[?？吗呢么][。！!]*$/u
const ACK = /^(?:嗯+|哦+|好[的啊]?|原来如此|知道了|明白了|行|收到|这样啊)[。！.!~～]*$/u
const SET_ASIDE = /(?:放(?:到|在)?一[边旁]|放一放|搁(?:置|一搁|一边)|[聊谈讲说]到这[里儿]?|到此结束)(?:吧|啦|了|啊)?(?:$|[。！？.!?,，、；;\s])/u
// Generic activity words alone cannot attribute someone else's work to the role.
const OTHER_OWNER = /(?:我|我们|他|她|他们|她们|同事|朋友|老师|同学)(?:自己)?(?:[的那这].{0,8}(?:篇|稿|作品|项目|手账|小本)|[一-龥]{0,6}(?:在写|在做|在忙|写到|改到|改完|最近写|忙什么|做到哪))|(?:帮我|给我|替我).{0,12}(?:稿|写|项目|作品|那篇|这篇)/u
const WRITING = /稿子|稿件|作品|写到|最近写|在写|那篇|这篇|改完|改到|手账|本本/u
const ROLE_ACTIVITY = /你(?:自己)?(?:[的那这].{0,8}(?:篇|稿|作品|项目|手账|小本)|在写|在忙|写到|做到哪|最近写|改到|改完)/u
const AUTHOR = /(?:我|他|她|同事|朋友|老师|同学).{0,12}(?:写|改|完成|自己).{0,12}(?:稿|作品|项目|篇|手账|小本)|(?:稿子|稿件|作品|项目).{0,6}(?:我|他|她)(?:自己)?(?:写|改|负责)/u

function otherOwner (text) {
  // A pronoun in “你的建议不错，我写完稿子了” is not an attribution.
  const clauses = text.split(/[，,。！？.!?；;\n]/u)
  if (clauses.some(c => ROLE_ACTIVITY.test(c))) return false
  return clauses.some(c => OTHER_OWNER.test(c) || AUTHOR.test(c))
}

function intent (text) {
  const raw = String(text || '')
  if (raw.length > 256) return 'long'
  const t = raw.trim()
  if (DROP.test(t) || SET_ASIDE.test(t)) return 'drop'
  if (otherOwner(t)) return 'other-owner'
  if (t.length > 48) return 'other'
  if (RETURN.test(t)) return 'return'
  if (ACK.test(t)) return 'ack'
  return ASIDE.test(t) ? 'aside' : 'other'
}

function canDiscuss (mode, text, activity) {
  if (['drop', 'return', 'other-owner', 'long'].includes(mode)) return false
  if (activity && WRITING.test(String(text).slice(0, 256)) && activity.kind !== 'write') return false
  return true
}

function live (ref, now) {
  return ref && now >= ref.lastAt && now - ref.openedAt < TTL_MS
}

// One slot per Session. A direct question replaces the old reference, but its
// new source is provisional until the host's final, non-silent delivery.
function create () {
  let slot = null
  function clear () { slot = null }
  function select (text, scope, channel, now) {
    const { roleId, workspace, generation } = scope
    if (!live(slot, now) || slot.pending || slot.roleId !== roleId || slot.workspace !== workspace ||
        slot.generation !== generation || slot.channel !== channel) clear()
    const mode = intent(text)
    // Preserve the bound source on a dismissal long enough for the host to
    // settle an in-flight activity share.  The slot itself is still cleared
    // immediately, so a generic topic change cannot be replayed later.
    const previous = slot?.activityId || ''
    if (mode === 'drop' || mode === 'other-owner') clear()
    if (slot) slot.lastAt = now
    return { roleId, workspace, mode, previous }
  }
  function observe (request, selected, scope, channel, turnId, now) {
    if (!selected || request.mode === 'drop') return clear()
    if (selected.held) {
      if (!slot || selected.id !== slot.activityId) return clear()
      if (request.mode === 'ack') return
      if (request.mode !== 'aside' || slot.interrupted) return clear()
      slot.interrupted = true
      return
    }
    if (request.mode === 'return') {
      if (!slot || selected.id !== slot.activityId) return clear()
      slot.pending = turnId
      return // an indirect continuation never extends the original lifetime
    }
    slot = { roleId: scope.roleId, workspace: scope.workspace, generation: scope.generation,
      channel, activityId: selected.id, openedAt: now, lastAt: now, interrupted: false, pending: turnId }
  }
  function delivered (turnId, now) {
    if (!turnId || slot?.pending !== turnId) return
    if (!live(slot, now)) return clear()
    slot.pending = null
    slot.interrupted = false
    slot.lastAt = now
  }
  return { select, observe, delivered, clear }
}

// Explicitly activity-directed dismissals are separate from generic
// conversation changes ("换个话题", "算了").  The host uses this narrow
// predicate only when no activity focus is currently bound.
function directDrop (text) {
  const t = String(text || '').trim()
  if (!t || intent(t) !== 'drop' || otherOwner(t)) return false
  return !/^[「“"'『>]|(?:如果|假如|假设|要是|比如|例如|他说|她说|朋友说|同事说|小说|台词|引用)|不是.{0,6}(?:不想听|别提|不聊)/u.test(t)
}

function activityDrop (text) {
  const t = String(text || '').trim()
  if (!directDrop(t)) return false
  return /(?:稿子|稿件|作品|手记|笔记|你写的|你那篇|你写那篇|写的东西|读的材料|阅读材料|你做的(?:东西|项目)?|这份稿|那份稿)/u.test(t)
}

module.exports = { create, intent, canDiscuss, activityDrop, directDrop }
