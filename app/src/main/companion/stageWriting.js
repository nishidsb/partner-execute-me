'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { resourceGate } = require('./activeCompanionship')
const grounding = require('./localGrounding')
const { isLocalModelEndpoint } = require('../../shared/model-endpoint')

const MINUTE = 60000
const AWAY_MS = 12 * MINUTE
const GIB = 1024 ** 3
function away (input, presence) {
  if (presence?.declaredAway === true && !(input?.humanAt > presence.since)) return true
  if (!input?.available) return false
  // On a fresh start there may be no key or mouse event yet. Never count an
  // interval before this worker became ready, including after reconnection.
  const idle = input.humanIdleMs ?? input.quietMs
  return Number.isFinite(idle) && idle >= AWAY_MS && (input.quietMs == null || input.quietMs >= AWAY_MS)
}
function dayOf (time) {
  const d = new Date(time)
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()
}

// One ledger for all roles. A scene token exists only in this process. Both a
// crash and a failed request consume their reservation. Never log prompt or key.
function createBudget ({ file, now = Date.now, exclusiveOwner = false }) {
  // Only the app that owns Electron's single-instance lock may reclaim a
  // pre-rename file after a crash. No request is sent before the rename.
  if (exclusiveOwner) {
    try { fs.unlinkSync(file + '.tmp') } catch {}
  }
  let storageRetryAt = 0
  function read (time) {
    let p
    try { p = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (err) {
      if (err.code !== 'ENOENT') throw err
      return { day: dayOf(time), present: 0, total: 0, started: 0, retryAt: 0 }
    }
    if (p?.version !== 1 || ![p.day, p.present, p.total, p.started, p.retryAt, p.calls].every(i => Number.isSafeInteger(i) && i >= 0) ||
        p.present > 3 || p.total < 1 || p.total > 6 || p.total < p.present || p.calls < 1 || p.calls > 2 ||
        typeof p.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(p.id) ||
        p.retryAt < p.started + 31 * MINUTE || p.day !== dayOf(p.started) || time < p.started || p.day > dayOf(time)) throw Error('invalid-writing-budget')
    return p
  }
  function eligible (p, time, isAway) {
    if ((p.total && time - p.started < 45 * MINUTE) || time < p.retryAt) return false
    return p.day !== dayOf(time) || (p.total < 6 && (isAway || p.present < 3))
  }
  function update (change) {
    try { persist(change) } catch (err) {
      if (err.code) storageRetryAt = now() + 30 * MINUTE
      throw err
    }
  }
  function persist (change) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    // All main-process callers serialize synchronously. Exclusive create also
    // prevents another instance from simultaneously spending the last scene.
    const fd = fs.openSync(tmp, 'wx')
    try {
      const time = now(), next = change(read(time), time)
      fs.writeFileSync(fd, JSON.stringify(next), 'utf8')
      fs.fsyncSync(fd)
    } catch (err) { fs.closeSync(fd); fs.unlinkSync(tmp); throw err }
    fs.closeSync(fd)
    try { fs.renameSync(tmp, file) } catch (err) {
      try { fs.unlinkSync(tmp) } catch {}
      throw err
    }
  }
  function available (isAway) {
    try {
      const time = now()
      if (time < storageRetryAt || fs.existsSync(file + '.tmp')) return false
      // The parent may not exist yet on a fresh portable installation.
      const dir = path.dirname(file)
      if (fs.existsSync(dir)) {
        if (!fs.statSync(dir).isDirectory()) return false
        fs.accessSync(dir, fs.constants.W_OK)
      }
      return eligible(read(time), time, isAway)
    } catch { return false }
  }
  function begin () {
    const id = randomUUID()
    let calls = 0, closed = false
    function charge (isAway) {
      if (closed || calls >= 2) throw Error('writing-call-limit')
      update((p, time) => {
        const day = dayOf(time)
        if (calls) {
          if (p.id !== id || p.day !== day || p.calls !== 1 || time - p.started >= 45 * MINUTE) throw Error('writing-scene-expired')
          return { ...p, calls: 2, retryAt: time + 31 * MINUTE }
        }
        if (!eligible(p, time, isAway)) throw Error('writing-quota')
        return { version: 1, id, day, started: time, retryAt: time + 31 * MINUTE, calls: 1,
          present: (day === p.day ? p.present : 0) + (isAway ? 0 : 1), total: (day === p.day ? p.total : 0) + 1 }
      })
      calls++
    }
    function finish (failed) {
      if (closed) return
      closed = true
      if (!calls || !failed) return
      update((p, time) => {
        if (p.id !== id) throw Error('writing-scene-expired')
        return { ...p, retryAt: Math.max(p.retryAt, time + 30 * MINUTE) }
      })
    }
    return { charge, finish, remaining: () => closed ? 0 : 2 - calls }
  }
  return { available, begin }
}

function cloudReady (c) {
  if (![c.apiBaseUrl, c.apiModel, c.apiKey].every(s => typeof s === 'string' && s.trim())) return false
  try {
    const url = new URL(c.apiBaseUrl)
    return /^https?:$/.test(url.protocol) && !isLocalModelEndpoint(url.href) && !url.username && !url.password
  } catch { return false }
}
function localAllowed (model, resources, running = false) {
  if (!model || !isLocalModelEndpoint(model.baseUrl) || !(model.sizeB >= 4)) return false
  if (!resources || !Number.isFinite(model.sizeB) || ![resources.freeBytes, resources.cpuLoad, resources.ageMs].every(n => Number.isFinite(n) && n >= 0)) return false
  if (running) return Number.isFinite(resources.foregroundGpuLoad) && resources.foregroundGpuLoad >= 0 && resources.freeBytes >= 768 * 1024 ** 2 && resources.cpuLoad < 0.9 && resources.foregroundGpuLoad < 0.35 && resources.ageMs <= 45000
  if (![resources.vramTotal, resources.vramUsed].every(n => Number.isFinite(n) && n >= 0)) return false
  const resident4b = /^qwen3\.5:4b(?:$|[-:])/i.test(model.model) && resources.resident4b === true && Number.isFinite(resources.residentAgeMs) && resources.residentAgeMs >= 0 && resources.residentAgeMs < 45000
  const reserve = resident4b ? 0.5 : Math.max(4, model.sizeB)
  return resourceGate({ ...resources, resident4b }).ok && resources.vramTotal - resources.vramUsed >= reserve * GIB
}

function create ({ budget, bus, config, isAway, models, resources, localTask, stream, allowed }) {
  function route () {
    if (!allowed()) return null
    const game = bus.isGamePeriod()
    // A game protects local GPU/CPU only. Cloud writing remains available when
    // its persistent budget and normal activity admission allow it.
    const local = !game && models().find(m => localAllowed(m, resources()))
    if (local && !localTask().status().quarantined && !localTask().status().active) return { local }
    if (cloudReady(config()) && budget.available(isAway())) return { cloud: true }
    return null
  }
  function open (selected) {
    const scene = selected?.cloud && budget.begin()
    let failed = false
    const yieldError = why => Object.assign(Error('writing-yield'), { code: 'WRITING_YIELD', why: String(why || 'writing-yield') })
    async function write (args) {
      const check = () => {
        if (args.signal?.aborted) throw yieldError('cancelled')
        if (failed || !allowed()) throw yieldError('writing-yield')
        if (selected?.local && bus.isGamePeriod()) throw yieldError('game-yield')
        if (args.runtimeAdmission) {
          const gate = args.runtimeAdmission()
          if (!gate?.ok) throw yieldError(gate?.why)
        }
      }
      check()
      if (selected?.local) return localTask().run({ ...args, taskKind: 'writing', stageModel: selected.local })
      if (!scene) throw yieldError('writing-unavailable')
      if (!scene.remaining()) throw Error('writing-call-limit')
      const c = config()
      const signal = AbortSignal.any([args.signal, AbortSignal.timeout(45000)].filter(Boolean))
      const extra = { max_tokens: Math.max(1, Math.min(1500, Math.floor(Number(args.maxTokens) || 1500))) }
      if (args.jsonMode) extra.response_format = args.jsonSchema
        ? { type: 'json_schema', json_schema: { name: 'writing_review', strict: true, schema: args.jsonSchema } }
        : { type: 'json_object' }
      let sent = false
      try {
        const result = await stream({ baseUrl: c.apiBaseUrl, model: c.apiModel, apiKey: c.apiKey,
          signal, messages: args.messages, temperature: args.temperature, extra,
          requireTerminal: true, noRetry: true, maxRounds: 1, beforeRequest () {
            check(); signal.throwIfAborted()
            const live = config()
            if (sent || !cloudReady(live) || ['apiBaseUrl', 'apiModel', 'apiKey'].some(k => live[k] !== c[k])) throw yieldError('writing-route-changed')
            try { scene.charge(isAway()) } catch (error) {
              if (['writing-quota', 'writing-scene-expired'].includes(error?.message)) throw yieldError(error.message)
              throw error
            }
            sent = true
          } })
        check(); signal.throwIfAborted()
        const text = result?.content
        if (!sent || result.finishReason !== 'stop' || !text?.trim() || text.length > 12000) throw Error('writing-incomplete')
        if (args.grounding && !grounding.validate(text, args.grounding).ok) throw Error('unsupported-detail')
        args.onDelta?.(text)
        return { content: text, finishReason: 'stop' }
      } catch (error) {
        failed = true
        // Providers can echo request fragments in their error body. Neither
        // the activity ledger nor the stage log needs that response.
        if (error?.code === 'WRITING_YIELD') throw error
        if (args.signal?.aborted) throw yieldError('cancelled')
        throw Error(signal.aborted ? 'writing-timeout' : 'cloud-writing-failed')
      }
    }
    return { write, cloud: !!scene, remaining: () => scene ? scene.remaining() : Infinity, finish: interrupted => scene && scene.finish(failed || interrupted) }
  }
  return { route, open }
}
module.exports = { create, createBudget, away, localAllowed, AWAY_MS }
