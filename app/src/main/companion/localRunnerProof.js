'use strict'
// Read-only proof for the existing Ollama service; never cancel shared jobs.
const {execFile}=require('node:child_process')
function create(options={}){
  const fetchImpl=options.fetchImpl||globalThis.fetch
  const exec=options.exec||execFile
  const pause=options.pause||(ms=>new Promise((r)=>setTimeout(r,ms)))
  const discover=options.discover
  async function nativeIdentity(url, signal){
    signal?.throwIfAborted()
    if(discover)return discover(url)
    if(process.platform!=='win32')return null
    const u=new URL(url),port=Number(u.port)
    if(u.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||!port)return null
    const script="$ErrorActionPreference='Stop'; $ids=@(Get-NetTCPConnection -State Listen -LocalPort "+port+" | Select-Object -ExpandProperty OwningProcess -Unique); if($ids.Count -ne 1){exit 2}; $all=@(Get-CimInstance Win32_Process); $root=$all|Where-Object {$_.ProcessId -eq $ids[0]}; if($root.Name -ne 'ollama.exe'){exit 3}; $desc=@($root.ProcessId); for($i=0;$i -lt 8;$i++){foreach($p in $all){if($desc -contains $p.ParentProcessId -and $desc -notcontains $p.ProcessId){$desc+=@($p.ProcessId)}}}; $rows=@(); foreach($p in $all){if($desc -contains $p.ProcessId -and $p.Name -eq 'llama-server.exe'){ $pm=[regex]::Match($p.CommandLine,'--port\\s+(\\d+)'); $hm=[regex]::Match($p.CommandLine,'--host\\s+(\\S+)'); if(!$pm.Success -or !$hm.Success -or $hm.Groups[1].Value -ne '127.0.0.1' -or $p.CommandLine -match '--api-key'){exit 4}; $rows+=@(@{pid=$p.ProcessId;created=$p.CreationDate.ToUniversalTime().ToString('o');port=[int]$pm.Groups[1].Value}) }}; if(!$rows.Count){exit 5}; @{root=$root.ProcessId;identity=(@($root.ProcessId,$root.CreationDate.ToUniversalTime().ToString('o'))+@($rows|Sort-Object pid|ForEach-Object {$_.pid.ToString()+':'+$_.created+':'+$_.port.ToString()})) -join '|';ports=@($rows|ForEach-Object {$_.port})}|ConvertTo-Json -Compress"
    return new Promise((resolve)=>{
      const child=exec('powershell.exe',['-NoProfile','-Command',script],{windowsHide:true,signal,timeout:6000,maxBuffer:8192},(e,out)=>{try{resolve(e?null:JSON.parse(out))}catch{resolve(null)}})
      try{const os=require('node:os');os.setPriority(child.pid,os.constants.priority.PRIORITY_BELOW_NORMAL)}catch{}
    })
  }
  return async function proof({url,model,signal}={}){
    const request=(url)=>{
      signal?.throwIfAborted()
      const timeout=AbortSignal.timeout(2000)
      return fetchImpl(url,{signal:signal?AbortSignal.any([signal,timeout]):timeout})
    }
    if(!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/v1\/?$/.test(url||''))return{stopped:false,method:'unsupported'}
    const root=url.replace(/\/v1\/?$/,'')
    async function absent(){try{const r=await request(root+'/api/ps');if(!r.ok)return false;const d=await r.json();return Array.isArray(d.models)&&!d.models.some(m=>m.name===model||m.model===model)}catch{return false}}
    try{
      const first=await nativeIdentity(url,signal)
      if(first?.ports?.length){
        const snapshots=[]
        for(let n=0;n<2;n++){
          const slots=[]
          for(const port of first.ports){
            const r=await request('http://127.0.0.1:'+port+'/slots')
            if(!r.ok)return{stopped:false,method:'native-unavailable'}
            const a=await r.json()
            if(!Array.isArray(a)||!a.length||a.some(s=>s.is_processing!==false))return{stopped:false,method:'native-busy'}
            slots.push({port,count:a.length})
          }
          snapshots.push({at:Date.now(),slots});if(!n)await pause(250)
        }
        const after=await nativeIdentity(url,signal)
        if(after?.identity!==first.identity)return{stopped:false,method:'native-drift'}
        return{stopped:true,method:'native-slots-idle',rootPid:first.root,snapshots}
      }
      if(await absent()){await pause(250);if(await absent())return{stopped:true,method:'model-absent'}}
    }catch{}
    return{stopped:false,method:'unconfirmed'}
  }
}
module.exports={create}
