'use strict'
// Dedicated trial subprocesses only. The guardian owns a private Windows kernel job;
// no PID discovered from a process-name search is ever passed to a kill operation.
const cp = require('node:child_process')
const os = require('node:os')
function create ({ guardian, exe, args = [], cwd, stdout, stderr, environment = {}, artifacts = [], affinity = 1280,
  memoryLimitBytes = 4 * 1024 ** 3, spawnImpl = cp.spawn } = {}) {
  if (process.platform !== 'win32') throw Error('CPU vision trial guardian requires Windows')
  const child = spawnImpl(guardian, [], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch {}
  let buffer = '', seq = 0, stopPromise = null, exited = false
  let startResolve
  let startReject
  const pending = new Map(), messages = []
  const started = new Promise((resolve, reject) => { startResolve = resolve; startReject = reject })
  const timer = setTimeout(() => { startReject(Error('Trial guardian startup timeout')); child.stdin.end() }, 10000)
  const exit = new Promise(resolve => child.once('exit', (code, signal) => {
    exited = true; clearTimeout(timer); startReject(Error('Trial guardian exited before start'))
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('Trial guardian exited without requested proof')) }
    pending.clear(); resolve({ code, signal, at: Date.now() })
  }))
  child.once('error', error => { clearTimeout(timer); startReject(error) })
  child.stdin.on('error', () => {})
  child.stdout.on('data', data => {
    buffer += data.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/^\uFEFF/, '').trim(); buffer = buffer.slice(index + 1)
      if (!line) continue
      let row; try { row = JSON.parse(line) } catch { continue }
      messages.push(row)
      if (row.kind === 'started') { clearTimeout(timer); startResolve(row) }
      if (row.kind === 'error' && row.id == null) { clearTimeout(timer); startReject(Error(row.error)) }
      const waiter = pending.get(row.id)
      if (waiter) { pending.delete(row.id); clearTimeout(waiter.timer); row.kind === 'error' ? waiter.reject(Error(row.error)) : waiter.resolve(row) }
    }
  })
  child.stderr.on('data', () => {}) // Never mix native or diagnostic output into the protocol.
  function ask (op, timeout = 3000) {
    if (exited) return Promise.reject(Error('Guardian no longer running'))
    const id = ++seq
    return new Promise((resolve, reject) => {
      const p = { resolve, reject, timer: setTimeout(() => { pending.delete(id); reject(Error('Missing guardian ' + op + ' proof')) }, timeout) }
      pending.set(id, p); child.stdin.write(JSON.stringify({ id, op }) + '\n')
    })
  }
  child.stdin.write(JSON.stringify({ exe, args, cwd, stdout, stderr, environment, artifacts, affinity, memoryLimitBytes }) + '\n')
  return { started, exit, guardianPid: child.pid, messages, metrics: () => ask('metrics'),
    stop (reason = 'cancel') {
      if (stopPromise) return stopPromise
      stopPromise = (async () => {
        let row
        try {
          await started
          row = await ask('stop', 8000)
          if (row.kind !== 'stopped' || row.activeProcesses !== 0 || row.rootExited !== true || row.confirmed !== true) throw Error('Private job stop not confirmed')
          await exit
          return { ...row, reason, backendStopped: true }
        } catch (e) {
          // Closing the guardian's input triggers job cleanup; without an acknowledged
          // zero-process proof the caller remains quarantined and cannot launch again.
          child.stdin.end()
          return { reason, backendStopped: false, error: e.message, proof: row || null }
        }
      })()
      return stopPromise
    }
  }
}
module.exports = { create }
