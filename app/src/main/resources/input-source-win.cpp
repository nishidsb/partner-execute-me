// 0.96.1: native-only LL hook thread. The callback neither allocates, serializes,
// waits for JS/IPC, nor injects input. An independent watchdog removes both hooks.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>

static constexpr ULONG_PTR OwnTag = 0x52595a41;
static HHOOK mouseHook = nullptr, keyHook = nullptr;
static DWORD hookThread = 0;
static HANDLE stopped;
static std::atomic<bool> alive{true};
static std::atomic<ULONGLONG> lease{0}, pump{0}, published{0};
static std::atomic<unsigned> reason{0}; // 1 lease, 2 pump, 3 pipe, 4 hotkey, 5 requested, 6 age, 7 hotkey install, 8 hook install, 9 pump wait
static std::atomic<ULONGLONG> faultPumpAge{0},faultLeaseAge{0},faultPublishAge{0},lastEventAge{0};
static std::atomic<DWORD> nativeError{0};
static unsigned healthReason(ULONGLONG leaseAge,ULONGLONG pumpAge,ULONGLONG publishAge,unsigned pending) {
  if(pending==6)return 6;
  if(leaseAge>1500)return 1;
  if(pumpAge>250)return 2;
  if(publishAge>1500)return 3;
  return 0;
}
struct Counts {
  std::atomic<ULONGLONG> human{0}, keys{0}, own{0}, other{0}, humanTick{0};
  std::atomic<ULONGLONG> mouseDown[3]{}, mouseUp[3]{}, moves[3]{};
  std::atomic<ULONGLONG> events{0}, lastTick{0}, receivedTick{0}, maxWorkUs{0}, maxAgeMs{0};
} stats;
static LONGLONG frequency = 0;
static std::atomic<unsigned> humanButtons{0},humanModifiers{0};
static bool emergencyHotkey=false;
static void maximum(std::atomic<ULONGLONG>& v, ULONGLONG n) {
  auto old=v.load(std::memory_order_relaxed);
  while(old<n&&!v.compare_exchange_weak(old,n,std::memory_order_relaxed)){}
}
static void detach(unsigned why) {
  if(!alive.exchange(false))return;
  reason=why;
  const auto at=GetTickCount64();
  faultPumpAge=at-pump.load();faultLeaseAge=at-lease.load();faultPublishAge=at-published.load();
  // No dependency on the message-pump thread or Node's event loop.
  if(mouseHook)UnhookWindowsHookEx(mouseHook);
  if(keyHook)UnhookWindowsHookEx(keyHook);
  SetEvent(stopped);
  PostThreadMessageW(hookThread,WM_QUIT,0,0);
}
static LRESULT observe(int code, WPARAM msg, LPARAM lp, bool key) {
  if(code>=0&&alive.load(std::memory_order_relaxed)) {
    LARGE_INTEGER begin,end;QueryPerformanceCounter(&begin);
    const auto now=GetTickCount64();
    const DWORD flags=key?reinterpret_cast<KBDLLHOOKSTRUCT*>(lp)->flags:reinterpret_cast<MSLLHOOKSTRUCT*>(lp)->flags;
    const DWORD tick=key?reinterpret_cast<KBDLLHOOKSTRUCT*>(lp)->time:reinterpret_cast<MSLLHOOKSTRUCT*>(lp)->time;
    const ULONG_PTR tag=key?reinterpret_cast<KBDLLHOOKSTRUCT*>(lp)->dwExtraInfo:reinterpret_cast<MSLLHOOKSTRUCT*>(lp)->dwExtraInfo;
    const unsigned source=(flags&(key?LLKHF_INJECTED:LLMHF_INJECTED))?(tag==OwnTag?1:2):0;
    const DWORD age=DWORD(now)-tick;
    lastEventAge=age;
    // A late event is diagnostic evidence only, never fresh human input.
    if(age>250){maximum(stats.maxAgeMs,age);reason.store(6);return CallNextHookEx(nullptr,code,msg,lp);}
    if(source==0){
      stats.human++;if(key)stats.keys++;stats.humanTick=now-age;
      unsigned bit=0;bool up=false;
      if(key){
        const auto vk=reinterpret_cast<KBDLLHOOKSTRUCT*>(lp)->vkCode;
        if(vk==VK_LSHIFT||vk==VK_RSHIFT)bit=1;
        if(vk==VK_LCONTROL||vk==VK_RCONTROL)bit=2;
        if(vk==VK_LMENU||vk==VK_RMENU)bit=4;
        if(vk==VK_LWIN||vk==VK_RWIN)bit=8;
        up=(flags&LLKHF_UP)!=0;
        if(bit){if(up)humanModifiers.fetch_and(~bit);else humanModifiers.fetch_or(bit);}
      }else{
        if(msg==WM_LBUTTONDOWN||msg==WM_LBUTTONUP)bit=1;
        if(msg==WM_RBUTTONDOWN||msg==WM_RBUTTONUP)bit=2;
        if(msg==WM_MBUTTONDOWN||msg==WM_MBUTTONUP)bit=4;
        up=msg==WM_LBUTTONUP||msg==WM_RBUTTONUP||msg==WM_MBUTTONUP;
        if(bit){if(up)humanButtons.fetch_and(~bit);else humanButtons.fetch_or(bit);}
      }
    }
    else if(source==1)stats.own++;else stats.other++;
    if(!key){
      if(msg==WM_LBUTTONDOWN||msg==WM_RBUTTONDOWN||msg==WM_MBUTTONDOWN||msg==WM_XBUTTONDOWN)stats.mouseDown[source]++;
      if(msg==WM_LBUTTONUP||msg==WM_RBUTTONUP||msg==WM_MBUTTONUP||msg==WM_XBUTTONUP)stats.mouseUp[source]++;
      if(msg==WM_MOUSEMOVE)stats.moves[source]++;
    }
    stats.events++;stats.lastTick=now-age;stats.receivedTick=now;maximum(stats.maxAgeMs,age);
    QueryPerformanceCounter(&end);maximum(stats.maxWorkUs,ULONGLONG((end.QuadPart-begin.QuadPart)*1000000/frequency));
    // Late evidence must never establish human presence; watchdog detaches outside callback.
    if(age>250)reason.store(6);
  }
  return CallNextHookEx(nullptr,code,msg,lp);
}
static LRESULT CALLBACK mouse(int c,WPARAM w,LPARAM l){return observe(c,w,l,false);}
static LRESULT CALLBACK keyboard(int c,WPARAM w,LPARAM l){return observe(c,w,l,true);}
static DWORD WINAPI inputLease(void*) {
  char buffer[64];DWORD n;
  while(alive&&ReadFile(GetStdHandle(STD_INPUT_HANDLE),buffer,sizeof(buffer),&n,nullptr)&&n){
    lease=GetTickCount64();if(memchr(buffer,'q',n)){detach(5);return 0;}
  }
  detach(1);return 0;
}
static DWORD WINAPI watchdog(void*) {
  while(WaitForSingleObject(stopped,50)==WAIT_TIMEOUT){
    const auto now=GetTickCount64();
    const unsigned why=healthReason(now-lease.load(),now-pump.load(),now-published.load(),reason.load());
    if(why){detach(why);break;}
  }
  return 0;
}
static ULONGLONG wall(){FILETIME ft;GetSystemTimeAsFileTime(&ft);ULARGE_INTEGER x;x.LowPart=ft.dwLowDateTime;x.HighPart=ft.dwHighDateTime;return x.QuadPart/10000-11644473600000ULL;}
static const char* session="";
static void reportUnavailable() {
  std::printf("{\"type\":\"unavailable\",\"instanceId\":\"%s\",\"at\":%llu,\"reasonCode\":%u,\"finalEventAgeMs\":%llu,\"maxEventAgeMs\":%llu,\"finalSourceTick\":%llu,\"finalReceivedTick\":%llu,\"finalPumpAgeMs\":%llu,\"finalLeaseAgeMs\":%llu,\"finalPublishAgeMs\":%llu,\"nativeError\":%lu}\n",session,wall(),reason.load(),lastEventAge.load(),stats.maxAgeMs.load(),stats.lastTick.load(),stats.receivedTick.load(),faultPumpAge.load(),faultLeaseAge.load(),faultPublishAge.load(),nativeError.load());
}
static DWORD WINAPI publish(void*) {
  setvbuf(stdout,nullptr,_IONBF,0);
  std::printf("{\"type\":\"ready\",\"protocol\":2,\"instanceId\":\"%s\",\"at\":%llu,\"pid\":%lu,\"emergencyHotkey\":%s}\n",session,wall(),GetCurrentProcessId(),emergencyHotkey?"true":"false");
  while(alive){
    const auto now=GetTickCount64(),ht=stats.humanTick.load();
    std::printf("{\"type\":\"sample\",\"protocol\":2,\"instanceId\":\"%s\",\"at\":%llu,\"humanSeq\":%llu,\"humanKeySeq\":%llu,\"ownSeq\":%llu,\"otherSeq\":%llu,\"humanAgeMs\":%llu,\"humanDown\":%llu,\"humanUp\":%llu,\"ownDown\":%llu,\"ownUp\":%llu,\"otherDown\":%llu,\"otherUp\":%llu,\"events\":%llu,\"sourceTick\":%llu,\"receivedTick\":%llu,\"maxWorkUs\":%llu,\"maxAgeMs\":%llu,\"pumpAgeMs\":%llu,\"humanButtons\":%u,\"humanModifiers\":%u}\n",
      session,wall(),stats.human.load(),stats.keys.load(),stats.own.load(),stats.other.load(),ht?now-ht:0,
      stats.mouseDown[0].load(),stats.mouseUp[0].load(),stats.mouseDown[1].load(),stats.mouseUp[1].load(),stats.mouseDown[2].load(),stats.mouseUp[2].load(),stats.events.load(),stats.lastTick.load(),stats.receivedTick.load(),stats.maxWorkUs.load(),stats.maxAgeMs.load(),now-pump.load(),humanButtons.load(),humanModifiers.load());
    if(ferror(stdout)){detach(3);break;}
    published=GetTickCount64();WaitForSingleObject(stopped,50);
  }
  reportUnavailable();
  return 0;
}
int main(int argc,char**argv){
  // Deterministic fault injection with no hook, IPC, input or desktop access.
  if(argc==2&&strcmp(argv[1],"--self-test")==0){
    const bool ok=healthReason(1500,250,1500,0)==0&&healthReason(0,251,0,0)==2&&healthReason(1501,0,0,0)==1&&healthReason(0,0,1501,0)==3&&healthReason(0,0,0,6)==6;
    std::printf("{\"selfTest\":%s,\"thresholdMs\":250,\"hooksInstalled\":false,\"cases\":5}\n",ok?"true":"false");return ok?0:1;
  }
  if(argc!=2||strlen(argv[1])!=36)return 64;session=argv[1];
  LARGE_INTEGER f;QueryPerformanceFrequency(&f);frequency=f.QuadPart;
  stopped=CreateEventW(nullptr,TRUE,FALSE,nullptr);hookThread=GetCurrentThreadId();
  MSG msg;PeekMessageW(&msg,nullptr,0,0,PM_NOREMOVE);lease=pump=published=GetTickCount64();
  mouseHook=SetWindowsHookExW(WH_MOUSE_LL,mouse,GetModuleHandleW(nullptr),0);
  if(!mouseHook)nativeError=GetLastError();
  keyHook=SetWindowsHookExW(WH_KEYBOARD_LL,keyboard,GetModuleHandleW(nullptr),0);
  if(!keyHook)nativeError=GetLastError();
  if(!mouseHook||!keyHook){detach(8);reportUnavailable();return 8;}
  // This hotkey is handled on the native input thread, even if Node is blocked.
  emergencyHotkey=RegisterHotKey(nullptr,1,MOD_CONTROL|MOD_ALT|MOD_SHIFT|MOD_NOREPEAT,VK_F11)!=0;
  if(!emergencyHotkey){nativeError=GetLastError();detach(7);reportUnavailable();return 7;}
  humanButtons=(GetAsyncKeyState(VK_LBUTTON)&0x8000?1:0)|(GetAsyncKeyState(VK_RBUTTON)&0x8000?2:0)|(GetAsyncKeyState(VK_MBUTTON)&0x8000?4:0);
  humanModifiers=(GetAsyncKeyState(VK_SHIFT)&0x8000?1:0)|(GetAsyncKeyState(VK_CONTROL)&0x8000?2:0)|(GetAsyncKeyState(VK_MENU)&0x8000?4:0)|((GetAsyncKeyState(VK_LWIN)|GetAsyncKeyState(VK_RWIN))&0x8000?8:0);
  HANDLE reader=CreateThread(nullptr,0,inputLease,nullptr,0,nullptr),guard=CreateThread(nullptr,0,watchdog,nullptr,0,nullptr),writer=CreateThread(nullptr,0,publish,nullptr,0,nullptr);
  // GetMessage may execute LL callbacks without returning a posted message.
  // WM_TIMER is low priority and is not a reliable pump heartbeat under input.
  // A bounded Peek/MsgWait loop progresses independently of timer dispatch.
  while(alive){
    pump=GetTickCount64();
    for(unsigned n=0;n<64&&alive&&PeekMessageW(&msg,nullptr,0,0,PM_REMOVE);++n){
      if(msg.message==WM_QUIT){detach(5);break;}
      if(msg.message==WM_HOTKEY){detach(4);break;}
      TranslateMessage(&msg);DispatchMessageW(&msg);
    }
    if(!alive)break;
    const auto result=MsgWaitForMultipleObjectsEx(1,&stopped,25,QS_ALLINPUT,MWMO_INPUTAVAILABLE);
    if(result==WAIT_FAILED){nativeError=GetLastError();detach(9);break;}
  }
  detach(5);UnregisterHotKey(nullptr,1);
  // Broken/blocked IPC must not leave a helper alive after hooks have been detached.
  WaitForSingleObject(writer,150);CloseHandle(reader);CloseHandle(guard);CloseHandle(writer);
  return reason.load()==5?0:int(reason.load());
}
