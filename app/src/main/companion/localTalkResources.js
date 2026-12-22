'use strict'
const os=require('node:os'),{execFile}=require('node:child_process')
function create({now=Date.now,exec=execFile,endpoint=()=>'',foreground=()=>null,readCpu=()=>os.cpus(),eligible=()=>false,game=()=>require('./inferBus').singleton.isGamePeriod(),platform=process.platform}={}){
  let previous=null,cpuLoad=null,gpu=null,busy=false,lastProbe=0,resident4b=null,residentAt=0,currentChild=null,stopped=false
  const script="$ErrorActionPreference='Stop'; $eng=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object {$_.Name -match 'engtype_(3D|Compute|CUDA)'} | Measure-Object -Property UtilizationPercentage -Maximum; $mem=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Measure-Object -Property DedicatedUsage -Maximum; $sizes=@(Get-ChildItem -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Video' | ForEach-Object {Get-ItemProperty -LiteralPath (Join-Path $_.PSPath '0000') -ErrorAction SilentlyContinue} | ForEach-Object {$_.'HardwareInformation.qwMemorySize'} | Where-Object {$_ -gt 0}); @{load=$eng.Maximum;used=$mem.Maximum;total=($sizes|Measure-Object -Maximum).Maximum}|ConvertTo-Json -Compress"
  let controller = null, ready = Promise.resolve(), finishProbe = null
  function yieldToInput () {
    if (controller) controller.abort()
    finishProbe?.(); finishProbe = null
    controller = null
    try { currentChild?.kill() } catch {}
    currentChild = null; busy = false
  }
  function suspend () {
    yieldToInput()
    gpu = null; lastProbe = 0
    previous = null; cpuLoad = null; resident4b = null; residentAt = 0
  }
  function sample(){
    if (stopped || game()) { suspend(); return status() }
    // Health transitions and status reads may occur in the same millisecond.
    // Windows CPU ticks are quantized; do not turn a tiny interval into 100%.
    if(!previous||now()-previous.at>=500){
      const cpus=readCpu(),idle=cpus.reduce((n,c)=>n+c.times.idle,0),total=cpus.reduce((n,c)=>n+Object.values(c.times).reduce((a,b)=>a+b,0),0)
      if(previous&&total>previous.total)cpuLoad=1-(idle-previous.idle)/(total-previous.total)
      previous={idle,total,at:now()}
    }
    if (!eligible()) {
      if (busy || gpu || controller) suspend()
      return status()
    }
    if(platform==='win32'&&!busy&&now()-lastProbe>30000){
      controller?.abort()
      busy=true;lastProbe=now()
      const task = controller = new AbortController()
      ready = new Promise(resolve => { finishProbe = resolve })
      const fgPid=Number(foreground()?.pid)||0
      const foregroundScript=script.replace("$eng=Get-CimInstance","$all=Get-CimInstance").replace("| Where-Object {$_.Name -match 'engtype_(3D|Compute|CUDA)'} | Measure-Object -Property UtilizationPercentage -Maximum;","| Where-Object {$_.Name -match 'engtype_(3D|Compute|CUDA)'}; $eng=$all | Measure-Object -Property UtilizationPercentage -Maximum; $fg=$all | Where-Object {$_.Name -like 'pid_"+fgPid+"_*'} | Measure-Object -Property UtilizationPercentage -Maximum;").replace("@{load=$eng.Maximum;","@{foreground=$fg.Maximum;load=$eng.Maximum;")
      const complete = (error, stdout) => {
        if(task.signal.aborted)return
        finishProbe?.(); finishProbe = null
        busy=false;currentChild=null;if(error || !eligible() || game())return
        try{const r=JSON.parse(stdout);if(Number.isFinite(r.load)&&r.total>0)gpu={at:now(),gpuLoad:r.load/100,foregroundGpuLoad:Number(r.foreground||0)/100,foregroundPid:fgPid,vramUsed:r.used,vramTotal:r.total}}catch{}
      }
      let child
      try {
        child = exec('powershell.exe', ['-NoProfile', '-Command', foregroundScript], { windowsHide: true, timeout: 10000, maxBuffer: 16384 }, complete)
      } catch (error) { complete(error); return status() }
      if (busy) currentChild=child
      if (task.signal.aborted || game() || !eligible()) { suspend(); return status() }
      if (child?.pid > 0) { try { os.setPriority(child.pid,os.constants.priority.PRIORITY_BELOW_NORMAL) } catch {} }
      const root=String(endpoint()||'').replace(/\/v1\/?$/,'')
      if(/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(root)){
        fetch(root+'/api/ps',{signal:AbortSignal.any([task.signal,AbortSignal.timeout(2500)])}).then(r=>r.json()).then(r=>{if(task.signal.aborted)return;resident4b=!!r.models?.some(m=>/^qwen3\.5:4b(?:$|[-:])/i.test(m.name));residentAt=now()}).catch(()=>{if(!task.signal.aborted)resident4b=null})
      }
    }
    return status()
  }
  function status(){return{cpuLoad,freeBytes:os.freemem(),...(gpu||{}),ageMs:gpu?Math.max(0,now()-gpu.at):Infinity,probing:busy,resident4b,residentAgeMs:residentAt?now()-residentAt:null}}
  async function refresh (signal) {
    signal?.throwIfAborted()
    sample()
    if (!busy) return
    const cancel = () => yieldToInput()
    signal?.addEventListener('abort', cancel, { once: true })
    try { await ready } finally { signal?.removeEventListener('abort', cancel) }
  }
  function stop(){stopped=true;suspend()}
  return{sample,status,stop,suspend,refresh,yieldToInput}
}
module.exports={create}
