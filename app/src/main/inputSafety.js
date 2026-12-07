'use strict'
// 0.96.2: elevated pipe ACLs may reject the same user's medium integrity client.
// Authenticated IPv4 loopback works without weakening Windows security settings.
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { randomUUID, timingSafeEqual } = require('node:crypto')

function create ({ app, input, cua, shortcuts, dir, log = () => {}, observe, onControl }) {
  const pipe = '\\\\.\\pipe\\partner-input-safety-' + process.pid + '-' + randomUUID()
  const token = randomUUID()
  const file = path.join(dir, 'input-health.json')
  let server = null
  let control = null
  let controlPort = 0
  let timer = null
  let off = null
  let quitting = false
  let hotkey = false
  function status () {
    // The capability is written only to the user's local file, never responses/logs.
    return { version: app.getVersion(), pid: process.pid, at: Date.now(), pipe,
      control: { host: '127.0.0.1', port: controlPort }, quitHotkey: hotkey,
      nativeDetachHotkey: 'Ctrl+Alt+Shift+F11', input: input.singleton.snapshot(), ...(observe ? { desktopVision: observe() } : {}) }
  }
  function save () {
    try {
      const s = status()
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file + '.tmp', JSON.stringify({ ...s, control: { ...s.control, token } }, null, 2))
      fs.renameSync(file + '.tmp', file)
    } catch (e) { log('[input-safety] health-write:' + e.code) }
  }
  function quit () {
    if (quitting) return
    quitting = true
    input.stop('emergency-quit')
    cua.stop()
    save()
    app.quit()
  }
  function register () {
    hotkey = shortcuts.register('Control+Alt+Shift+F12', quit)
    if (!hotkey) log('[input-safety] quit hotkey unavailable; local control remains available')
    return hotkey
  }
  function reply (socket, cmd, authenticated = false) {
    if (cmd === 'quit') socket.end(JSON.stringify({ ok: true, pid: process.pid }) + '\n', quit)
    else if (cmd === 'status') socket.end(JSON.stringify(status()) + '\n')
    else if (authenticated && onControl && ['trial-status', 'trial-metrics', 'trial-context', 'trial-pause', 'trial-resume', 'input-reset', 'active-status', 'active-generate', 'active-output', 'active-stop', 'active-playback', 'active-playback-fail', 'active-playback-interrupt'].includes(cmd)) {
      socket.setTimeout(cmd==='active-generate'?60000:12000)
      Promise.resolve().then(() => onControl(cmd)).then(result => socket.end(JSON.stringify(result) + '\n'), () => socket.end(JSON.stringify({ ok: false, reason: 'control-failed' }) + '\n'))
    }
    else socket.end(JSON.stringify({ ok: false, reason: 'unknown-command' }) + '\n')
  }
  function connection (socket, authenticated) {
    socket.setTimeout(1500, () => socket.destroy())
    let raw = ''
    let handled = false
    socket.on('data', b => {
      if (handled) return
      raw += b
      if (raw.length > 512) return socket.destroy()
      if (!raw.includes('\n')) return
      handled = true
      if (!authenticated) return reply(socket, raw.trim())
      let request
      try { request = JSON.parse(raw.trim()) } catch { return socket.destroy() }
      const supplied = Buffer.from(String(request && request.token || ''))
      const expected = Buffer.from(token)
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        socket.end(JSON.stringify({ ok: false, reason: 'unauthorized' }) + '\n')
        return
      }
      reply(socket, request.cmd, true)
    })
    socket.on('error', () => {})
  }
  function start () {
    off = input.singleton.on('snapshot', s => {
      if (!s.available) { cua.cancelInput(); save(); log('[input-safety] ' + s.health.reason) }
    })
    server = net.createServer(socket => connection(socket, false))
    server.on('error', e => log('[input-safety] pipe:' + e.code))
    server.listen(pipe)
    control = net.createServer(socket => connection(socket, true))
    control.maxConnections = 4
    control.on('error', e => log('[input-safety] loopback:' + e.code))
    control.listen(0, '127.0.0.1', () => { controlPort = control.address().port; save() })
    timer = setInterval(save, 1000)
    timer.unref()
    save()
  }
  function stop () {
    clearInterval(timer)
    if (off) off()
    if (server) server.close()
    if (control) control.close()
    save()
  }
  return { start, stop, register, quit, status, file }
}
module.exports = { create }
