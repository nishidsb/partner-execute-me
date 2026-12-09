'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')

exports.register = function register (test, specName, worker = 'replay-worker.cjs') {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, specName), 'utf8'))
  const parent = process.env.NPC_P2_RUN || os.tmpdir()
  fs.mkdirSync(parent, { recursive: true })
  const output = fs.mkdtempSync(path.join(parent, specName.replace('.json', '') + '-'))
  for (const c of spec.cases) test(c.id, () => {
    const network = path.join(output, c.id + '.network.jsonl')
    const r = spawnSync(process.execPath, ['--max-old-space-size=768', '--require', path.join(__dirname, 'network-guard.cjs'), path.join(__dirname, worker), path.join(output, c.id), c.id, specName], {
      encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 6 * 1024 * 1024,
      env: { ...process.env, TZ: 'Asia/Shanghai', NPC_P0_NETWORK_LOG: network }
    })
    fs.writeFileSync(path.join(output, c.id + '.log'), (r.stdout || '') + (r.stderr || ''))
    fs.writeFileSync(path.join(output, c.id + '.exit'), String(r.status ?? -1) + '\n')
    const file = path.join(output, c.id, 'observations.json')
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
    const net = fs.readFileSync(network, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    assert.equal(r.status, 0, JSON.stringify({ output, error: r.error?.message, checks: result?.checks?.filter(x => !x.met), stderr: r.stderr }))
    assert.equal(result.met, true)
    assert.equal(result.caseSpecHash, c.caseSpecHash)
    assert.deepEqual(net.filter(x => x.event !== 'guard-loaded'), [])
  })
}
