'use strict'
const os=require('node:os'),{execFile}=require('node:child_process')
function create({now=Date.now,exec=execFile,endpoint=()=>'',foreground=()=>null,readCpu=()=>os.cpus()}={}){
  let previous=null,cpuLoad=null,gpu=null,busy=false,lastProbe=0,resident4b=null,residentAt=0,currentChild=null,stopped=false
  const script="$ErrorActionPreference='Stop'; $eng=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object {$_.Name -match 'engtype_(3D|Compute|CUDA)'} | Measure-Object -Property UtilizationPercentage -Maximum; $mem=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Measure-Object -Property DedicatedUsage -Maximum; $sizes=@(Get-ChildItem -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Video' | ForEach-Object {Get-ItemProperty -LiteralPath (Join-Path $_.PSPath '0000') -ErrorAction SilentlyContinue} | ForEach-Object {$_.'HardwareInformation.qwMemorySize'} | Where-Object {$_ -gt 0}); @{load=$eng.Maximum;used=$mem.Maximum;total=($sizes|Measure-Object -Maximum).Maximum}|ConvertTo-Json -Compress"
  function sample(){
    // Health transitions and status reads may occur in the same millisecond.
    // Windows CPU ticks are quantized; do not turn a tiny interval into 100%.
    if(!previous||now()-previous.at>=500){
      const cpus=readCpu(),idle=cpus.reduce((n,c)=>n+c.times.idle,0),total=cpus.reduce((n,c)=>n+Object.values(c.times).reduce((a,b)=>a+b,0),0)
      if(previous&&total>previous.total)cpuLoad=1-(idle-previous.idle)/(total-previous.total)
      previous={idle,total,at:now()}
    }
    if(!stopped&&process.platform==='win32'&&!busy&&now()-lastProbe>30000){
      busy=true;lastProbe=now()
      const fgPid=Number(foreground()?.pid)||0
      const foregroundScript=script.replace("$eng=Get-CimInstance","$all=Get-CimInstance").replace("| Where-Object {$_.Name -match 'engtype_(3D|Compute|CUDA)'} | Measure-Object -Property UtilizationPercentage -Maximum;","| Where-Object {$_.Name -match 'engtype_(3D|Compute|CUDA)'}; $eng=$all | Measure-Object -Property UtilizationPercentage -Maximum; $fg=$all | Where-Object {$_.Name -like 'pid_"+fgPid+"_*'} | Measure-Object -Property UtilizationPercentage -Maximum;").replace("@{load=$eng.Maximum;","@{foreground=$fg.Maximum;load=$eng.Maximum;")
      const child=exec('powershell.exe',['-NoProfile','-Command',foregroundScript],{windowsHide:true,timeout:10000,maxBuffer:16384},(error,stdout)=>{
        busy=false;currentChild=null;if(error)return
        try{const r=JSON.parse(stdout);if(Number.isFinite(r.load)&&r.total>0)gpu={at:now(),gpuLoad:r.load/100,foregroundGpuLoad:Number(r.foreground||0)/100,foregroundPid:fgPid,vramUsed:r.used,vramTotal:r.total}}catch{}
      })
      currentChild=child
      try{os.setPriority(child.pid,os.constants.priority.PRIORITY_BELOW_NORMAL)}catch{}
      const root=String(endpoint()||'').replace(/\/v1\/?$/,'')
      if(/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(root)){
        fetch(root+'/api/ps',{signal:AbortSignal.timeout(2500)}).then(r=>r.json()).then(r=>{resident4b=!!r.models?.some(m=>/^qwen3\.5:4b(?:$|[-:])/i.test(m.name));residentAt=now()}).catch(()=>{resident4b=null})
      }
    }
    return status()
  }
  function status(){return{cpuLoad,freeBytes:os.freemem(),...(gpu||{}),ageMs:gpu?Math.max(0,now()-gpu.at):Infinity,probing:busy,resident4b,residentAgeMs:residentAt?now()-residentAt:null}}
  function stop(){stopped=true;try{currentChild?.kill()}catch{}}
  return{sample,status,stop}
}
module.exports={create}
