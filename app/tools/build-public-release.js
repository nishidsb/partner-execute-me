'use strict'

/**
 * Build the public, sanitized Windows artifacts from a clean public checkout.
 * Private Spine resources and Spine runtime packages are explicitly excluded.
 */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')

function git (args) {
  return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', windowsHide: true }).trim()
}

if (git(['status', '--porcelain'])) {
  throw new Error('Public release build requires a clean worktree')
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
if (!/-public\./.test(pkg.version)) {
  throw new Error('Public build must use a distinct -public.<n> version')
}
for (const dep of Object.keys(pkg.dependencies || {})) {
  if (/esotericsoftware|^spine-(canvas|webgl)-/.test(dep)) {
    throw new Error('Spine runtime dependency is not allowed in the public build: ' + dep)
  }
}

const sourceCommit = git(['rev-parse', 'HEAD'])
const shortCommit = sourceCommit.slice(0, 7)
const builtAt = new Date().toISOString()
const buildInfoPath = path.join(ROOT, 'build-info.json')
const buildInfo = {
  schemaVersion: 1,
  stage: 'public-sanitized',
  appVersion: pkg.version,
  buildId: `${pkg.version}-g${shortCommit}-public`,
  sourceCommit,
  shortCommit,
  sourceDirty: false,
  builtAt,
  target: 'win-nsis+portable',
  arch: 'x64',
  publicSanitized: true,
  inputsDigest: 'public-sanitized-no-private-assets'
}

execFileSync(process.execPath, [path.join(ROOT, 'tools', 'build-companion-libs.public.js')], {
  cwd: ROOT,
  stdio: 'inherit',
  windowsHide: true
})
fs.writeFileSync(buildInfoPath, JSON.stringify(buildInfo, null, 2) + '\n', 'utf8')

try {
  execFileSync(process.execPath, [
    path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js'),
    '--config', path.join(ROOT, 'tools', 'electron-builder.public.json'),
    '--win', 'nsis', 'portable',
    '--x64',
    '--publish', 'never'
  ], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true
  })
} finally {
  fs.rmSync(buildInfoPath, { force: true })
}

console.log(JSON.stringify({ ok: true, version: pkg.version, sourceCommit, output: 'dist/' }, null, 2))
