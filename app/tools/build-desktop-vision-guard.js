'use strict'
const path = require('node:path'), fs = require('node:fs'), cp = require('node:child_process'), crypto = require('node:crypto')
if (process.platform !== 'win32') throw Error('The dedicated CPU trial guardian is Windows-only')
const root = path.resolve(__dirname, '..'), source = path.join(root, 'resources/desktop-vision-guard-win.cs'), output = path.join(root, 'resources/desktop-vision-guard-win.exe')
const compiler = path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
const result = cp.spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/reference:System.Web.Extensions.dll', '/out:' + output, source], { encoding: 'utf8', windowsHide: true })
if (result.status !== 0) throw Error(result.stdout + result.stderr)
console.log(JSON.stringify({ output, bytes: fs.statSync(output).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex') }))
