'use strict'
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), net = require('node:net')
const owned = require('./ownedVisionProcess'), policy = require('./desktopVisionTrial')
const SCHEMA = { type: 'string', enum: ['browser', 'document', 'editor', 'video', 'game', 'unknown'] }
const LEGACY_SCHEMA = { type: 'object', properties: { scene: { type: 'string', enum: SCHEMA.enum }, phase: { type: 'string', enum: ['reading', 'editing', 'menu', 'dialog', 'unknown'] } }, required: ['scene', 'phase'], additionalProperties: false }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function port () {
  for (let n = 11545; n < 11585; n++) if (await new Promise((resolve) => { const s = net.createServer(); s.once('error', () => resolve(false)); s.listen(n, '127.0.0.1', () => s.close(() => resolve(true))) })) return n
  throw Error('No free dedicated trial port')
}
function create (options = {}) {
  const fetchImpl = options.fetchImpl || ((...a) => fetch(...a))
  const audit = options.audit || (() => {})
  const createOwned = options.createOwned || owned.create
  const guardian = options.guardian || path.resolve(__dirname, '../../../resources/desktop-vision-guard-win.exe').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  const workingDirectory = options.workingDirectory
  const diagnosticsDirectory = options.diagnosticsDirectory
  const diagnosticsVerbosity = options.diagnosticsVerbosity || 0
  const idleTimer = options.idleTimer || setTimeout
  const clearIdleTimer = options.clearIdleTimer || clearTimeout
  let instance = null, busy = false, closed = false, quarantine = false, ttl = null, lastStop = null, verified = new Map()
  function emit (event, fields = {}) { try { audit({ event, trial: true, at: Date.now(), ...fields }) } catch {} }
  async function release (reason = 'gate') {
    clearIdleTimer(ttl); ttl = null
    const p = instance
    if (!p) return { backendStopped: !quarantine, reason: 'not-started' }
    const proof = await p.owner.stop(reason)
    lastStop = proof; quarantine = proof.backendStopped !== true
    emit('trial-backend-stop', { reason, confirmed: !quarantine, activeProcesses: proof.activeProcesses, elapsedMs: proof.elapsedMs })
    if (!quarantine && instance === p) instance = null
    return proof
  }
  function files (a) {
    const guardianHash = crypto.createHash('sha256').update(fs.readFileSync(guardian)).digest('hex')
    if (guardianHash !== a.guardianSha256) throw Error('Trial guardian SHA mismatch')
    const all = a.artifacts.map(f => { const s = fs.statSync(f.path); return { ...f, fingerprint: [s.size, s.mtimeMs, f.sha256].join(':') } })
    return { all, pending: all.filter(f => verified.get(f.path) !== f.fingerprint).map(({ path: file, sha256 }) => ({ path: file, sha256 })) }
  }
  async function ensure (a, signal) {
    clearIdleTimer(ttl); ttl = null
    if (instance?.entry.id !== a.id && instance) {
      if ((await release('trial-model-change')).backendStopped !== true) throw Error('Old private backend stop unknown')
    }
    if (instance) return instance
    if (closed || quarantine || signal?.aborted) throw Error('Trial closed or cancelled')
    const checked = files(a), n = await port(), base = 'http://127.0.0.1:' + n
    if (closed || quarantine || signal?.aborted) throw Error('Trial cancelled before process creation')
    const logRoot = workingDirectory || path.dirname(a.runtime)
    const output = diagnosticsDirectory ? path.join(diagnosticsDirectory, a.id + '-stdout.log') : 'NUL'
    const error = diagnosticsDirectory ? path.join(diagnosticsDirectory, a.id + '-stderr.log') : 'NUL'
    if (diagnosticsDirectory) fs.mkdirSync(diagnosticsDirectory, { recursive: true })
    const model = a.artifacts.find(f => f.role === 'model').path, projector = a.artifacts.find(f => f.role === 'projector').path
    const environment = { OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2', MKL_NUM_THREADS: '2', CUDA_VISIBLE_DEVICES: '-1', HIP_VISIBLE_DEVICES: '-1', GGML_VK_VISIBLE_DEVICES: '-1' }
    let args
    const apiKey = crypto.randomBytes(24).toString('hex')
    if (a.backend === 'ollama-native') {
      args = ['serve']; Object.assign(environment, { OLLAMA_HOST: '127.0.0.1:' + n, OLLAMA_MODELS: a.modelsDirectory, OLLAMA_NO_CLOUD: '1',
        OLLAMA_DEBUG: '0', OLLAMA_CONTEXT_LENGTH: '2048', OLLAMA_MAX_LOADED_MODELS: '1', OLLAMA_NUM_PARALLEL: '1', OLLAMA_KEEP_ALIVE: '0', OLLAMA_VULKAN: '0', LLAMA_ARG_CACHE_RAM: '0' })
    } else {
      args = ['-m', model, '--mmproj', projector, '--host', '127.0.0.1', '--port', String(n), '--alias', a.modelId,
        '-ngl', '0', '--no-mmproj-offload', '-t', '2', '-tb', '2', '--cpu-mask', '0x500', '--cpu-mask-batch', '0x500', '--prio', '-1', '--api-key', apiKey,
        '-c', '2048', '-b', '32', '-ub', '32', '-np', '1', '--cache-ram', '0', '--no-warmup',
        '--image-min-tokens', '32', '--image-max-tokens', String(a.maxImageTokens || 192), '--no-webui', '--offline', '--slots', '--reasoning', 'off', '--reasoning-budget', '0', '--log-verbosity', String(diagnosticsDirectory ? diagnosticsVerbosity : 0)]
    }
    const owner = createOwned({ guardian, exe: a.runtime, args, environment, artifacts: checked.pending, cwd: logRoot, stdout: output, stderr: error, affinity: 1280 })
    const p = { owner, entry: a, base, apiKey, startedAt: Date.now(), artifactsVerified: false,
      launch: { exe: a.runtime, model, projector, cwd: logRoot, args: args.map((value, i) => args[i - 1] === '--api-key' ? '[redacted]' : value), environment } }; instance = p
    const started = await owner.started
    p.rootPid = started.rootPid
    p.verifiedArtifacts = started.verifiedArtifacts || []
    for (const f of checked.all) verified.set(f.path, f.fingerprint)
    p.artifactsVerified = true
    emit('trial-backend-start', { model: a.modelId, digest: a.digest, rootPid: started.rootPid, privateJob: true, threads: 2, gpuLayers: 0 })
    const until = Date.now() + 20000
    while (Date.now() < until) {
      if (signal?.aborted) throw Error('Trial cancelled during startup')
      const m = await owner.metrics()
      if (m.activeProcesses === 0) throw Error('Private backend exited')
      if (m.availableMemoryBytes < 768 * 1024 ** 2) throw Error('Insufficient current memory')
      try { const r = await fetchImpl(base + (a.backend === 'ollama-native' ? '/api/version' : '/health'), { signal, headers: a.backend === 'llama.cpp' ? { Authorization: 'Bearer ' + apiKey } : {} }); if (r.ok) return p } catch (e) { if (signal?.aborted) throw e }
      await pause(80)
    }
    throw Error('Dedicated trial backend startup timeout')
  }
  async function describe (image, o, a) {
    if (busy || closed || quarantine) return { ok: false, reason: quarantine ? 'backend-stop-unconfirmed' : 'single-flight', backendStopped: !quarantine }
    if (!policy.validateEntry(a) || !o.allowed?.() || o.signal?.aborted) return { ok: false, reason: 'trial-record-unverified', backendStopped: true }
    const encoded = /^data:image\/(?:png|jpeg);base64,([a-z\d+/=]+)$/i.exec(String(image || ''))
    if (!encoded || encoded[1].length > 2 * 1024 * 1024) return { ok: false, reason: 'invalid-image', backendStopped: true }
    busy = true
    const abort = () => { release('client-cancel').catch(() => {}) }
    o.signal?.addEventListener('abort', abort, { once: true })
    try {
      const p = await ensure(a, o.signal)
      if (!o.allowed() || o.signal?.aborted) throw Error('Trial generation changed')
      const format = a.output === 'legacy-scene-phase' ? LEGACY_SCHEMA : SCHEMA
      let url, body
      if (a.backend === 'ollama-native') {
        const tags = await (await fetchImpl(p.base + '/api/tags', { signal: o.signal })).json()
        if (!tags.models?.some(m => m.name === a.modelId && m.digest === a.digest)) throw Error('Actual private model digest mismatch')
        url = p.base + '/api/chat'; body = { model: a.modelId, stream: false, think: false, keep_alive: Math.ceil(a.idleTtlMs / 1000) + 's', format,
          options: { temperature: 0, num_predict: a.maxTokens, num_ctx: 2048, num_thread: 2, num_batch: 32, num_gpu: 0 }, messages: [{ role: 'user', content: a.prompt, images: [encoded[1]] }] }
      } else {
        url = p.base + '/v1/chat/completions'; body = { model: a.modelId, stream: false, temperature: 0, max_tokens: a.maxTokens,
          response_format: { type: 'json_schema', json_schema: { name: 'scene', strict: true, schema: format } },
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }, { type: 'text', text: a.prompt }] }],
          ...(a.family.startsWith('qwen') ? { chat_template_kwargs: { enable_thinking: false } } : {}) }
      }
      if (!o.allowed() || o.signal?.aborted) throw Error('Trial cancelled before image POST')
      const requestedAt = Date.now()
      o.onRequest?.(); emit('trial-http-start', { model: a.modelId, profile: 'cpu', traceId: o.traceId })
      const response = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...(a.backend === 'llama.cpp' ? { Authorization: 'Bearer ' + p.apiKey } : {}) }, body: JSON.stringify(body), signal: o.signal })
      if (!response.ok) throw Error('Private trial HTTP ' + response.status)
      const j = await response.json(), message = a.backend === 'ollama-native' ? j.message : j.choices?.[0]?.message
      const done = a.backend === 'ollama-native' ? j.done === true : j.choices?.[0]?.finish_reason === 'stop'
      if (j.model !== a.modelId || !done || message?.thinking || message?.reasoning_content) throw Error('Private model output protocol mismatch')
      let rawScene; try { const v = JSON.parse(String(message?.content || '')); rawScene = typeof v === 'string' ? v : v?.scene } catch {}
      const fused = policy.fuse(rawScene, { quality: o.quality, own: o.foreground?.own, corrected: o.corrected })
      emit('trial-classification', { model: a.modelId, rawScene: SCHEMA.enum.includes(rawScene) ? rawScene : 'invalid', fusedScene: fused.scene, adopted: fused.adopted, reason: fused.reason,
        traceId: o.traceId, elapsedMs: Date.now() - requestedAt, promptTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens })
      ttl = idleTimer(() => { release('bounded-idle-release').catch(() => {}) }, a.idleTtlMs); ttl?.unref?.()
      return { ok: true, trial: true, value: { scene: fused.scene, phase: 'unknown' }, backendStopped: true, model: a.modelId, digest: a.digest }
    } catch (e) {
      const proof = await release(o.signal?.aborted ? 'client-cancel' : 'local-failure')
      return { ok: false, reason: o.signal?.aborted ? 'client-cancelled' : 'local-failure', backendStopped: proof.backendStopped === true, trial: true }
    } finally { busy = false; o.signal?.removeEventListener('abort', abort) }
  }
  async function dispose () { closed = true; return release('host-stop') }
  async function metrics () {
    const p = instance
    return p ? { ...await p.owner.metrics(), launch: p.launch, verifiedArtifacts: p.verifiedArtifacts } : { activeProcesses: 0, lastStop }
  }
  return { describe, release, dispose, metrics,
    status: () => ({ busy, quarantined: quarantine, artifactsVerified: instance?.artifactsVerified === true, privateBackend: !!instance,
      rootPid: instance?.rootPid || null, guardianPid: instance?.owner.guardianPid || null, model: instance?.entry.modelId || null,
      runtime: instance?.entry.runtime || null,
      modelPath: instance?.launch.model || null, projectorPath: instance?.launch.projector || null,
      lastStopConfirmed: lastStop?.backendStopped === true,
      lastStop: lastStop ? { confirmed: lastStop.backendStopped === true, activeProcesses: lastStop.activeProcesses, rootExited: lastStop.rootExited, elapsedMs: lastStop.elapsedMs, reason: lastStop.reason } : null }) }
}
module.exports = { create, SCHEMA, LEGACY_SCHEMA }
