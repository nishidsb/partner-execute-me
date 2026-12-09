'use strict'
// Opt-in production TTS against an already started isolated profiling server.
const { app } = require('electron'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const root = path.resolve(__dirname, '../..'), out = path.resolve(process.argv[2] || ''), sourceFile = path.resolve(process.argv[3] || '')
const rel = path.relative(path.join(root, 'work'), out)
if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || fs.existsSync(out)) throw Error('Fresh output under work required')
fs.mkdirSync(out, { recursive: true }); app.setPath('userData', path.join(out, 'user-data'))
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const report = { startedAt: new Date().toISOString(), modelRequests: 0, endpoint: 'http://127.0.0.1:9886', syntheticOnly: true, shared9880Touched: false, playback: false }
const save = () => fs.writeFileSync(path.join(out, 'synthesis.json'), JSON.stringify(report, null, 2) + '\n')
app.whenReady().then(async () => {
  const status = await fetch(report.endpoint + '/__profile/status', { signal: AbortSignal.timeout(5000) }).then(r => r.json())
  if (!status.runToken || !status.loopbackOnly || !status.runtimeLoadedWeightsVerified || status.shared9880Touched !== false) throw Error('Verified isolated server required')
  report.server = status
  const source = JSON.parse(fs.readFileSync(sourceFile)), turn = source.turns.find(t => t.id === 2)
  if (!turn?.result?.content) throw Error('Complete current primary model turn required')
  const tts = require(path.join(root, 'src/main/companion/tts.js'))
  const bridge = require(path.join(root, 'src/main/petBridge.js'))
  const script = tts.spokenOnly(bridge.extractInlineAct(turn.result.content).text)
  if (/\[action:/i.test(script)) throw Error('Inline action leaked into speech')
  report.modelText = { file: sourceFile, id: turn.id, text: turn.result.content, sha256: sha(fs.readFileSync(sourceFile)) }
  report.script = script; report.ttsSourceSha256 = sha(fs.readFileSync(path.join(root, 'src/main/companion/tts.js'))); save()
  const started = Date.now()
  const audio = await tts.speak({ provider: 'gptsovits', baseUrl: report.endpoint, text: script, textLang: 'zh', refAudio: status.reference.path, promptText: status.qualityRecipe.prompt_text, promptLang: status.qualityRecipe.prompt_lang, localOnly: true, signal: AbortSignal.timeout(180000) })
  report.synthesisMs = Date.now() - started; report.result = audio
  const wav = fs.readFileSync(require('node:url').fileURLToPath(audio.url)), dest = path.join(out, 'primary.wav'); fs.writeFileSync(dest, wav)
  report.audio = { path: dest, sha256: sha(wav), script, caption: script, origin: 'fresh local GPT-SoVITS via production tts.speak from retained current primary model response', audit: tts.auditGsvAudio(wav, script) }
  report.completedAt = new Date().toISOString(); save()
  fs.writeFileSync(path.join(out, 'bundle.json'), JSON.stringify({ audio: report.audio, modelText: report.modelText, synthesis: { file: path.join(out, 'synthesis.json'), sha256: sha(fs.readFileSync(path.join(out, 'synthesis.json'))) } }, null, 2) + '\n')
  app.exit(0)
}).catch(error => { report.error = error.stack; save(); console.error(error.message); app.exit(1) })
