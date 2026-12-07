'use strict'
/**
 * 分级验收检查执行与记录工具（第 4 节）
 *
 * 对当前 Git HEAD 执行指定检查命令，按执行序号保存原始 stdout/stderr 日志（失败原日志永久保留，不覆盖），
 * 并在全部通过时生成/更新 work/local-delivery-experience-1/checks/<commit>.json 供封版核对。
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync, execFileSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const WORK_CHECKS = path.join(ROOT, 'work', 'local-delivery-experience-1', 'checks')

function gitHead () {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
}

function runChecks ({ stage, riskLevel, tests = [], filesToCheck = [], unverified = [] }) {
  const commit = gitHead()
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${commit.slice(0, 7)}`
  const logDir = path.join(WORK_CHECKS, 'logs', runId)
  fs.mkdirSync(logDir, { recursive: true })

  const commands = []
  if (filesToCheck.length > 0) {
    for (const f of filesToCheck) {
      commands.push({
        label: `syntax:${f}`,
        cmd: `node --check ${f}`,
        bin: process.execPath,
        args: ['--check', f]
      })
    }
  }
  commands.push({
    label: 'audit',
    cmd: 'node tools/audit.js',
    bin: process.execPath,
    args: ['tools/audit.js']
  })
  commands.push({
    label: 'wirecheck',
    cmd: 'node tools/wirecheck.js',
    bin: process.execPath,
    args: ['tools/wirecheck.js']
  })
  if (tests.length > 0) {
    commands.push({
      label: 'targeted-tests',
      cmd: `node --test --test-concurrency=1 ${tests.join(' ')}`,
      bin: process.execPath,
      args: ['--test', '--test-concurrency=1', ...tests]
    })
  }

  const results = []
  let allPassed = true
  for (let i = 0; i < commands.length; i++) {
    const item = commands[i]
    const startedAt = Date.now()
    const proc = spawnSync(item.bin, item.args, {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024
    })
    const durationMs = Date.now() - startedAt
    const exitCode = typeof proc.status === 'number' ? proc.status : 1
    const safeLabel = item.label.replace(/[^a-zA-Z0-9._-]+/g, '_')
    const logRel = path.relative(ROOT, path.join(logDir, `${String(i + 1).padStart(2, '0')}-${safeLabel}.log`)).split(path.sep).join('/')
    const combinedOut = `# CMD: ${item.cmd}\n# EXIT: ${exitCode}\n# DURATION_MS: ${durationMs}\n\n--- STDOUT ---\n${proc.stdout || ''}\n--- STDERR ---\n${proc.stderr || ''}\n`
    fs.writeFileSync(path.join(ROOT, logRel), combinedOut, 'utf8')
    const status = exitCode === 0 ? 'passed' : 'failed'
    if (exitCode !== 0) allPassed = false
    results.push({
      cmd: item.cmd,
      exitCode,
      status,
      durationMs,
      logFile: logRel
    })
  }

  const record = {
    schemaVersion: 1,
    stage,
    commit,
    riskLevel,
    at: new Date().toISOString(),
    runId,
    passed: allPassed,
    commands: results,
    envSkipped: [],
    unverified
  }

  const runRecordAbs = path.join(logDir, 'checks-run.json')
  fs.writeFileSync(runRecordAbs, JSON.stringify(record, null, 2) + '\n', 'utf8')

  if (allPassed) {
    const commitRecordAbs = path.join(WORK_CHECKS, `${commit}.json`)
    fs.writeFileSync(commitRecordAbs, JSON.stringify(record, null, 2) + '\n', 'utf8')
  }

  return record
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  let stage = 'unspecified'
  let riskLevel = 'L'
  const filesToCheck = []
  const tests = []
  const unverified = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--stage' && argv[i + 1]) stage = argv[++i]
    else if (a === '--risk' && argv[i + 1]) riskLevel = argv[++i]
    else if (a === '--check' && argv[i + 1]) filesToCheck.push(argv[++i])
    else if (a === '--test' && argv[i + 1]) tests.push(argv[++i])
    else if (a === '--unverified' && argv[i + 1]) unverified.push(argv[++i])
  }
  const res = runChecks({ stage, riskLevel, filesToCheck, tests, unverified })
  console.log(JSON.stringify({
    commit: res.commit,
    stage: res.stage,
    riskLevel: res.riskLevel,
    passed: res.passed,
    commands: res.commands.map((c) => ({ cmd: c.cmd, exitCode: c.exitCode, status: c.status }))
  }, null, 2))
  if (!res.passed) process.exit(1)
}

module.exports = { runChecks }
