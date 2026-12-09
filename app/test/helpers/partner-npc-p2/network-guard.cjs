'use strict'
// P0 evaluation only. Permit sockets solely to ephemeral servers created by
// this synthetic replay family. Never contact an existing model/TTS service.
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const crypto = require('node:crypto')
const logFile = process.env.NPC_P0_NETWORK_LOG
if (!logFile) throw new Error('NPC_P0_NETWORK_LOG is required')
const append = row => fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), pid: process.pid, ...row }) + '\n')
const loopback = host => ['localhost', '127.0.0.1', '::1', '[::1]', '::ffff:127.0.0.1'].includes(String(host || 'localhost').toLowerCase())
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  const token = crypto.randomUUID()
  this.once('listening', () => {
    const a = this.address()
    if (a && typeof a === 'object') {
      append({ event: 'listen', token, port: a.port, loopback: loopback(a.address) })
      this.once('close', () => append({ event: 'close', token, port: a.port }))
    }
  })
  return listen.apply(this, args)
}
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  let x = Array.isArray(args[0]) ? args[0] : args
  let host, port
  if (x[0] && typeof x[0] === 'object') { host = x[0].host; port = x[0].port }
  else { port = x[0]; host = typeof x[1] === 'string' ? x[1] : 'localhost' }
  const live = new Map()
  for (const line of fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(line)
    if (r.event === 'listen') live.set(r.token, r)
    if (r.event === 'close') live.delete(r.token)
  }
  const allowed = loopback(host) && [...live.values()].some(r => r.port === Number(port))
  append({ event: allowed ? 'synthetic-connect' : 'blocked-connect', port: Number(port) || 0, loopback: loopback(host) })
  if (!allowed) throw Object.assign(new Error('P0 blocked a socket outside registered synthetic servers'), { code: 'NPC_P0_NETWORK_BLOCKED' })
  return connect.apply(this, args)
}
append({ event: 'guard-loaded' })

const http = require('node:http')
const serverEmit = http.Server.prototype.emit
http.Server.prototype.emit = function(event, ...args) {
  if (event === 'request') append({event:'synthetic-http-request', method:args[0].method, port:this.address()?.port || 0})
  return serverEmit.call(this, event, ...args)
}
