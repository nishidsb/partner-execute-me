'use strict'
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const root = path.resolve(__dirname, '../..')
const out = path.resolve(process.argv[2] || path.join(root, 'work/partner-npc-shared-choice-20261206/native03'))
const logFile = out + '.log'
if (fs.existsSync(out) || fs.existsSync(logFile)) throw Error('Fresh output and log required')
const fd = fs.openSync(logFile, 'wx'), env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(require('electron'), [path.join(__dirname, 'native.cjs'), out], { cwd: root, env, windowsHide: true, stdio: ['ignore', fd, fd] })
const timeout = setTimeout(() => child.kill(), 60000)
child.on('error', error => { clearTimeout(timeout); fs.closeSync(fd); console.error(error); process.exitCode = 1 })
child.on('exit', (code, signal) => {
  clearTimeout(timeout); fs.closeSync(fd)
  const observed = { code, signal, at: new Date().toISOString() }
  fs.writeFileSync(out + '-process-exit.json', JSON.stringify(observed, null, 2) + '\n')
  try {
    const result = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'))
    fs.writeFileSync(path.join(out, 'process-exit.json'), JSON.stringify(observed, null, 2) + '\n')
    assert.equal(code, 0, 'native child exit')
    assert.equal(result.exitCode, code, 'reported and observed exit codes agree')
    assert.equal(result.status, 'PASSED'); assert.equal(result.passed, true)
    assert.equal(result.error, undefined, 'successful result has no error')
    console.log(JSON.stringify({ passed: true, observed, result: path.join(out, 'result.json') }))
  } catch (error) { console.error(error.stack); process.exitCode = 1 }
})
