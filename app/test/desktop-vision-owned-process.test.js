'use strict'
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { create } = require('../src/main/companion/ownedVisionProcess')
test('dedicated guardian limits and terminates its child and grandchild, not just a client connection', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ryza-vision-job-'))
  const p = create({ guardian: path.resolve(__dirname, '../resources/desktop-vision-guard-win.exe'), exe: process.execPath,
    args: ['-e', 'require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});setInterval(()=>{},1000)'],
    cwd: dir, stdout: path.join(dir, 'out.log'), stderr: path.join(dir, 'err.log') })
  try {
    const started = await p.started
    assert.equal(started.privateJob, true); assert.equal(started.killOnClose, true)
    let m
    for (let i = 0; i < 20; i++) { m = await p.metrics(); if (m.activeProcesses >= 2) break; await new Promise(resolve => setTimeout(resolve, 40)) }
    assert.equal(m.activeProcesses, 2); assert.equal(m.processes.length, 2)
    assert.ok(m.processes.every(r => r.priority === 'BelowNormal' && r.affinity === 1280))
    assert.ok(m.processes.every(r => r.pid !== process.pid))
    const stop = await p.stop('test-real-stop')
    assert.equal(stop.backendStopped, true); assert.equal(stop.activeProcesses, 0); assert.equal(stop.rootExited, true)
    assert.match(stop.proof, /kernel job/)
    assert.equal(await p.stop('idempotent'), stop)
  } finally { await p.stop('test-finally') }
})
