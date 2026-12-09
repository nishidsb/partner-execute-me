'use strict'
// Explicit manifest, optimistic hash checks, per-file backups. Does not touch running processes.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const root=path.resolve(__dirname,'..'),evidence=process.argv[2]
if(!evidence||!path.isAbsolute(evidence))throw Error('absolute evidence directory required')
const install=path.join(process.env.LOCALAPPDATA,'Programs','Ryza Assistant','ryza-assistant-app','resources','app')
const hash=p=>fs.existsSync(p)?crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'):null
const changed=JSON.parse(fs.readFileSync(path.join(evidence,'changed-files.json')))
let previous=null
try { previous=JSON.parse(fs.readFileSync(path.join(evidence,'deployment-manifest.json'))) } catch { }
// vision.js is a detected concurrent task; both copies already match. Never deploy or roll it back here.
const rows=changed.filter(r=>r.file!=='src/main/companion/vision.js')
rows.push({file:'package.json',before:hash(path.join(evidence,'baseline-package.json')),current:hash(path.join(root,'package.json'))})
for(const r of rows){if(!r.file.startsWith('src/')&&r.file!=='package.json')throw Error('out-of-scope manifest');if(hash(path.join(root,r.file))!==r.current)throw Error('source changed '+r.file);const old=previous&&previous.files.find(x=>x.file===r.file);if(hash(path.join(install,r.file))!==(old?old.installedAfter:r.before))throw Error('installed changed '+r.file)}
const suffix=previous?previous.suffix:'.bak-'+new Date().toISOString().replace(/\D/g,'').slice(0,14)+'-r18'
const manifest={version:'0.96.0',at:Date.now(),source:root,install,suffix,noRestart:true,files:[]}
for(const r of rows){
 const dest=path.join(install,r.file),backup=dest+suffix
 const old=previous&&previous.files.find(x=>x.file===r.file)
 if(r.before&&!old)fs.copyFileSync(dest,backup)
 fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(root,r.file),dest)
 manifest.files.push({...r,destination:dest,backup:r.before?backup:null,installedAfter:hash(dest)})
 fs.writeFileSync(path.join(evidence,'deployment-manifest.json'),JSON.stringify(manifest,null,2))
}
manifest.pass=manifest.files.every(r=>r.current===r.installedAfter)
fs.writeFileSync(path.join(evidence,'deployment-manifest.json'),JSON.stringify(manifest,null,2))
const rollback=`# Run after closing Partner yourself. Restores only this task's manifest.\n$manifest = Get-Content -LiteralPath '${path.join(evidence,'deployment-manifest.json').replaceAll("'","''")}' -Raw | ConvertFrom-Json\nforeach ($f in $manifest.files) {\n  $actual = (Get-FileHash -LiteralPath $f.destination -Algorithm SHA256).Hash.ToLowerInvariant()\n  if ($actual -ne $f.installedAfter) { throw ('File changed after deployment: ' + $f.destination) }\n}\nforeach ($f in $manifest.files) {\n  if ($f.backup) { Copy-Item -LiteralPath $f.backup -Destination $f.destination -Force }\n  else { Remove-Item -LiteralPath $f.destination }\n}\n`
fs.writeFileSync(path.join(evidence,'rollback-r18.ps1'),rollback)
console.log(JSON.stringify({version:manifest.version,files:manifest.files.length,newFiles:manifest.files.filter(r=>!r.before).length,suffix,pass:manifest.pass,noRestart:true}))
if(!manifest.pass)process.exitCode=1
