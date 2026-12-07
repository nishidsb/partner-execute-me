'use strict'
const path = require('node:path'), crypto = require('node:crypto')
const manifest = require('./desktop-vision-trials.json')
const SHA = /^[a-f0-9]{64}$/i
const FAMILIES = new Set(['qwen35-08', 'qwen35-2b', 'lfm25-vl-450m', 'smolvlm2-256m', 'smolvlm2-500m', 'lfm3-vl-2b'])
const SCENES = new Set(['browser', 'document', 'editor', 'video', 'game', 'unknown'])
function validateEntry (e) {
  if (!e || e.mode !== 'revocable-assistance' || e.eligible !== true || !FAMILIES.has(e.family) ||
    !['llama.cpp', 'ollama-native'].includes(e.backend) || e.profile !== 'cpu' || e.threads !== 2 || e.context !== 2048 || e.batch !== 32 ||
    ![384, 512, 768].includes(e.longEdge) || ![24, 32, 40, 96].includes(e.maxTokens) || e.gpuLayers !== 0 ||
    !Number.isInteger(e.quality?.total) || e.quality.total < 40 || !Number.isInteger(e.quality.correct) ||
    e.quality.correct / e.quality.total < 0.7 || e.quality.correct > e.quality.total ||
    !SHA.test(e.evidence?.manifestSha256 || '') || !e.evidence?.run || !Number.isFinite(e.cost?.hotP95Ms) || e.cost.hotP95Ms <= 0 ||
    !Number.isFinite(e.minIntervalMs) || e.minIntervalMs < 15000 || !Number.isInteger(e.perMinute) || e.perMinute < 1 || e.perMinute > 4 ||
    !Number.isFinite(e.idleTtlMs) || e.idleTtlMs < 15000 || e.idleTtlMs > 120000 ||
    !SHA.test(e.guardianSha256 || '') || !e.runtime || !path.isAbsolute(e.runtime) ||
    !e.modelId || !/^[a-z\d:_.\/-]+$/i.test(e.modelId) || !['label-json', 'legacy-scene-phase'].includes(e.output) ||
    !e.prompt || crypto.createHash('sha256').update(e.prompt).digest('hex') !== e.promptSha256 ||
    !Array.isArray(e.artifacts) || !e.artifacts.some(a => a.role === 'model') || !e.artifacts.some(a => a.role === 'projector') ||
    !e.artifacts.some(a => a.path === e.runtime) || e.artifacts.some(a => !path.isAbsolute(a.path || '') || !SHA.test(a.sha256 || ''))) return false
  if (e.backend === 'ollama-native' && (!e.modelsDirectory || !path.isAbsolute(e.modelsDirectory) || !SHA.test(e.digest || ''))) return false
  return true
}
function approved (config = {}, records = manifest) {
  if (config.desktopAwarenessTrialOn !== true || records.schema !== 1 || records.mode !== 'revocable-assistance') return { ok: false, reason: 'trial-off' }
  const e = records.entries?.find(e => e.id === (config.desktopAwarenessTrialId || records.defaultId))
  if (!validateEntry(e)) return { ok: false, reason: 'trial-record-unverified' }
  return { ...e, ok: true, trial: true, ownedBackend: true, localOnly: true, model: e.modelId,
    gameCpuOptIn: config.desktopAwarenessGameCpuTrial === true && e.allowGameCpu === true,
    digest: e.digest || e.artifacts.find(a => a.role === 'model').sha256 }
}
function gameAllowed (a, config = {}) {
  return a?.ok === true && a.trial === true && a.ownedBackend === true && a.profile === 'cpu' && a.threads === 2 &&
    a.gameCpuOptIn === true && config.desktopAwarenessGameCpuTrial === true
}
function fuse (scene, { quality, own = false, corrected = false } = {}) {
  if (own) return { adopted: false, scene: 'unknown', reason: 'own-window' }
  if (corrected) return { adopted: false, scene: 'unknown', reason: 'user-corrected' }
  if (quality && (quality.darkFraction > 0.98 || quality.grayStd < 2.5)) return { adopted: false, scene: 'unknown', reason: 'insufficient-visible-evidence' }
  if (!SCENES.has(scene) || scene === 'unknown') return { adopted: false, scene: 'unknown', reason: 'model-unknown-or-invalid' }
  return { adopted: true, scene, phase: 'unknown', reason: 'inferred-visible-content-only' }
}
module.exports = { approved, validateEntry, gameAllowed, fuse, FAMILIES }
