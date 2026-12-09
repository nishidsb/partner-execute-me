// 0.97.1 trial: owns only processes it creates, with a private Windows job.
// No input, window, screen, or user-data API is used here.
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Security.Cryptography;
using System.Web.Script.Serialization;

public static class VisionTrialGuard {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimits { public long PerProcessUserTimeLimit,PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize,MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass,SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong ReadOperationCount,WriteOperationCount,OtherOperationCount,ReadTransferCount,WriteTransferCount,OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits { public BasicLimits Basic; public Io Io; public UIntPtr ProcessMemoryLimit,JobMemoryLimit,PeakProcessMemoryUsed,PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long TotalUserTime,TotalKernelTime,ThisPeriodTotalUserTime,ThisPeriodTotalKernelTime; public uint TotalPageFaultCount,TotalProcesses,ActiveProcesses,TotalTerminatedProcesses; }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup { public uint cb; public IntPtr reserved,desktop,title; public uint x,y,xSize,ySize,xChars,yChars,fill,flags; public ushort show,reserved2; public IntPtr reservedPtr,stdin,stdout,stderr; }
  [StructLayout(LayoutKind.Sequential)] struct ProcInfo { public IntPtr process,thread; public uint pid,tid; }
  [StructLayout(LayoutKind.Sequential)] struct Security { public uint length; public IntPtr descriptor; [MarshalAs(UnmanagedType.Bool)] public bool inherit; }
  [StructLayout(LayoutKind.Sequential)] class Memory { public uint length=(uint)Marshal.SizeOf(typeof(Memory)),load; public ulong totalPhysical,availablePhysical,totalPage,availablePage,totalVirtual,availableVirtual,availableExtended; }
  [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int type,IntPtr info,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int type,IntPtr info,uint size,IntPtr returned);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint exitCode);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint exitCode);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out ProcInfo process);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFile(string path,uint access,uint share,ref Security security,uint creation,uint flags,IntPtr template);
  [DllImport("kernel32.dll")] static extern uint SetFilePointer(IntPtr file,int distance,IntPtr high,uint method);
  [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx([In,Out] Memory memory);
  class Artifact { public string path {get;set;} public string sha256 {get;set;} }
  class Config { public string exe {get;set;} public string[] args {get;set;} public string cwd {get;set;} public string stdout {get;set;} public string stderr {get;set;} public ulong affinity {get;set;} public ulong memoryLimitBytes {get;set;} public Dictionary<string,string> environment {get;set;} public Artifact[] artifacts {get;set;} }
  static readonly JavaScriptSerializer Json=new JavaScriptSerializer(); static IntPtr Job=IntPtr.Zero; static ProcInfo Root; static Config Cfg;
  static void Error(string operation) { throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),operation); }
  static T Info<T>(int type) { int n=Marshal.SizeOf(typeof(T));IntPtr b=Marshal.AllocHGlobal(n);try { if(!QueryInformationJobObject(Job,type,b,(uint)n,IntPtr.Zero))Error("query private job");return (T)Marshal.PtrToStructure(b,typeof(T)); }finally{Marshal.FreeHGlobal(b);} }
  static string Quote(string value) { var b=new StringBuilder("\"");int slashes=0;foreach(char c in value??""){if(c=='\\'){slashes++;continue;}if(c=='\"'){b.Append('\\',slashes*2+1);b.Append(c);slashes=0;continue;}b.Append('\\',slashes);slashes=0;b.Append(c);}b.Append('\\',slashes*2);b.Append('"');return b.ToString(); }
  static void Write(object value) { Console.WriteLine(Json.Serialize(value));Console.Out.Flush(); }
  static uint[] Pids() { IntPtr b=Marshal.AllocHGlobal(4096);try{if(!QueryInformationJobObject(Job,3,b,4096,IntPtr.Zero))Error("query private job processes");int n=Marshal.ReadInt32(b,4);var ids=new uint[n];for(int i=0;i<n;i++)ids[i]=(uint)(UIntPtr.Size==8?Marshal.ReadInt64(b,8+i*8):Marshal.ReadInt32(b,8+i*4));return ids;}finally{Marshal.FreeHGlobal(b);} }
  static object Metrics(object id) { var a=Info<Accounting>(1);var mem=new Memory();GlobalMemoryStatusEx(mem);var processes=new List<object>();foreach(uint pid in Pids()){try{var p=Process.GetProcessById((int)pid);processes.Add(new{pid=pid,priority=p.PriorityClass.ToString(),affinity=p.ProcessorAffinity.ToInt64(),workingSetBytes=p.WorkingSet64,privateBytes=p.PrivateMemorySize64,cpuSeconds=p.TotalProcessorTime.TotalSeconds});}catch{}}return new{id=id,kind="metrics",at=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),rootPid=Root.pid,activeProcesses=a.ActiveProcesses,cpuSeconds=(a.TotalUserTime+a.TotalKernelTime)/10000000.0,availableMemoryBytes=mem.availablePhysical,processes=processes,affinity=Cfg.affinity,priority="BelowNormal",privateJob=true,hardwareIsolation=false}; }
  static object Stop(object id) { var watch=Stopwatch.StartNew();if(!TerminateJobObject(Job,1))Error("terminate only private job");Accounting a;do{a=Info<Accounting>(1);if(a.ActiveProcesses==0)break;Thread.Sleep(5);}while(watch.ElapsedMilliseconds<6000);return new{id=id,kind="stopped",at=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),rootPid=Root.pid,activeProcesses=a.ActiveProcesses,rootExited=WaitForSingleObject(Root.process,1000)==0,confirmed=a.ActiveProcesses==0,elapsedMs=watch.ElapsedMilliseconds,proof="private kernel job active-process count zero; root process signaled",scope="only processes created under this private job"}; }
  public static int Main() { IntPtr output=IntPtr.Zero,error=IntPtr.Zero,input=IntPtr.Zero;try{
    Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);string first=Console.ReadLine();if(first==null)return 1;Cfg=Json.Deserialize<Config>(first);if(Cfg==null||!File.Exists(Cfg.exe)||Cfg.affinity==0)throw new Exception("Invalid dedicated process configuration");
    Process.GetCurrentProcess().PriorityClass=ProcessPriorityClass.BelowNormal;Process.GetCurrentProcess().ProcessorAffinity=new IntPtr((long)Cfg.affinity);
    foreach(var artifact in Cfg.artifacts??new Artifact[0]){string actual;using(var stream=new FileStream(artifact.path,FileMode.Open,FileAccess.Read,FileShare.Read,1024*1024))using(var hash=SHA256.Create()){actual=BitConverter.ToString(hash.ComputeHash(stream)).Replace("-","").ToLowerInvariant();}if(!String.Equals(actual,artifact.sha256,StringComparison.OrdinalIgnoreCase))throw new Exception("Trial artifact SHA256 mismatch: "+artifact.path);}
    Job=CreateJobObject(IntPtr.Zero,null);if(Job==IntPtr.Zero)Error("create private job");var lim=new ExtendedLimits();lim.Basic.LimitFlags=0x2000|0x20|0x10;lim.Basic.PriorityClass=0x4000;lim.Basic.Affinity=new UIntPtr(Cfg.affinity);if(Cfg.memoryLimitBytes>0){lim.Basic.LimitFlags|=0x200;lim.JobMemoryLimit=new UIntPtr(Cfg.memoryLimitBytes);}int size=Marshal.SizeOf(lim);IntPtr ptr=Marshal.AllocHGlobal(size);try{Marshal.StructureToPtr(lim,ptr,false);if(!SetInformationJobObject(Job,9,ptr,(uint)size))Error("set private job limits");}finally{Marshal.FreeHGlobal(ptr);}
    if(Cfg.environment!=null)foreach(var kv in Cfg.environment)Environment.SetEnvironmentVariable(kv.Key,kv.Value,EnvironmentVariableTarget.Process);
    var sa=new Security();sa.length=(uint)Marshal.SizeOf(sa);sa.inherit=true;output=CreateFile(Cfg.stdout,0x40000000,3,ref sa,4,0x80,IntPtr.Zero);error=CreateFile(Cfg.stderr,0x40000000,3,ref sa,4,0x80,IntPtr.Zero);input=CreateFile("NUL",0x80000000,3,ref sa,3,0x80,IntPtr.Zero);if(output.ToInt64()==-1||error.ToInt64()==-1||input.ToInt64()==-1)Error("open dedicated logs");SetFilePointer(output,0,IntPtr.Zero,2);SetFilePointer(error,0,IntPtr.Zero,2);
    var si=new Startup();si.cb=(uint)Marshal.SizeOf(si);si.flags=0x100;si.stdout=output;si.stderr=error;si.stdin=input;var command=new StringBuilder(Quote(Cfg.exe));foreach(string arg in Cfg.args??new string[0])command.Append(" ").Append(Quote(arg));
    if(!CreateProcess(Cfg.exe,command,IntPtr.Zero,IntPtr.Zero,true,0x08000000|0x4|0x4000,IntPtr.Zero,Cfg.cwd,ref si,out Root))Error("create owned suspended process");
    if(!AssignProcessToJobObject(Job,Root.process)){TerminateProcess(Root.process,2);Error("assign owned process to private job");}if(ResumeThread(Root.thread)==0xffffffff)Error("resume owned process");
    Write(new{kind="started",rootPid=Root.pid,guardianPid=Process.GetCurrentProcess().Id,privateJob=true,killOnClose=true,affinity=Cfg.affinity,priority="BelowNormal",hardwareIsolation=false,verifiedArtifacts=Cfg.artifacts??new Artifact[0]});string line;
    while((line=Console.ReadLine())!=null){var commandRow=Json.Deserialize<Dictionary<string,object>>(line);object id=commandRow.ContainsKey("id")?commandRow["id"]:null;string op=Convert.ToString(commandRow["op"]);if(op=="metrics")Write(Metrics(id));else if(op=="stop"){Write(Stop(id));break;}else Write(new{id=id,kind="error",error="unknown operation"});}
    return 0;
  }catch(Exception e){try{Write(new{kind="error",error=e.Message,win32=Marshal.GetLastWin32Error()});}catch{}return 1;}
  finally{if(Job!=IntPtr.Zero){TerminateJobObject(Job,1);CloseHandle(Job);}if(Root.thread!=IntPtr.Zero)CloseHandle(Root.thread);if(Root.process!=IntPtr.Zero)CloseHandle(Root.process);foreach(IntPtr h in new[]{input,output,error})if(h!=IntPtr.Zero&&h.ToInt64()!=-1)CloseHandle(h);}}
}
