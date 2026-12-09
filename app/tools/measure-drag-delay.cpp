// User-operated diagnostic window. No global hook, input injection, keyboard
// collection, external window control, or raw coordinate logs. Own-window and
// cursor positions exist only as the previous in-memory sample.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <atomic>
#include <cstdio>
#include <cmath>
#include <algorithm>

static HWND target=nullptr;
static std::atomic<bool> running{true},dragging{false};
static HANDLE finished;
static ULONGLONG began=0;
struct Stats {
 std::atomic<ULONGLONG> raw{0},rawMoves{0},legacy{0},rawMaxAge{0},legacyMaxAge{0},ageOver100{0},clockAnomalies{0};
 std::atomic<ULONGLONG> drags{0},windowMoves{0},polls{0},maxPollGap{0},cursorStable50Moves{0},cursorStable100Moves{0},maxTailAfterStop{0};
 std::atomic<ULONGLONG> maxTailDistance{0};
} stats;
static void maximum(std::atomic<ULONGLONG>&n,ULONGLONG v){auto old=n.load();while(old<v&&!n.compare_exchange_weak(old,v)){};}
static void age(std::atomic<ULONGLONG>&v){const DWORD a=GetTickCount()-DWORD(GetMessageTime());if(a>60000){stats.clockAnomalies++;return;}maximum(v,a);if(a>100)stats.ageOver100++;}
static DWORD WINAPI observe(void*){
 POINT oldCursor{};RECT oldRect{};GetCursorPos(&oldCursor);GetWindowRect(target,&oldRect);
 ULONGLONG cursorChanged=GetTickCount64(),last=cursorChanged;
 POINT stoppedAt{oldRect.left,oldRect.top};
 while(running){
  const auto now=GetTickCount64();maximum(stats.maxPollGap,now-last);last=now;
  POINT cursor{};RECT rect{};
  if(GetCursorPos(&cursor)&&GetWindowRect(target,&rect)){
   stats.polls++;
   if(cursor.x!=oldCursor.x||cursor.y!=oldCursor.y){cursorChanged=now;stoppedAt={rect.left,rect.top};}
   const bool moved=rect.left!=oldRect.left||rect.top!=oldRect.top;
   if(dragging&&moved){
    stats.windowMoves++;const auto tail=now-cursorChanged;
    if(tail>=50)stats.cursorStable50Moves++;
    if(tail>=100)stats.cursorStable100Moves++;
    maximum(stats.maxTailAfterStop,tail);
    if(tail>=50)maximum(stats.maxTailDistance,ULONGLONG(std::llround(std::hypot(double(rect.left-stoppedAt.x),double(rect.top-stoppedAt.y)))));
   }
   oldCursor=cursor;oldRect=rect;
  }
  if(WaitForSingleObject(finished,8)!=WAIT_TIMEOUT)break;
 }
 return 0;
}
static LRESULT CALLBACK windowProc(HWND hwnd,UINT msg,WPARAM w,LPARAM l){
 switch(msg){
 case WM_INPUT:{
  alignas(RAWINPUT) BYTE data[256];UINT size=sizeof(data);
  if(GetRawInputData(HRAWINPUT(l),RID_INPUT,data,&size,sizeof(RAWINPUTHEADER))!=UINT(-1)){
   const auto* r=reinterpret_cast<RAWINPUT*>(data);
   if(r->header.dwType==RIM_TYPEMOUSE){stats.raw++;age(stats.rawMaxAge);if(r->data.mouse.lLastX||r->data.mouse.lLastY)stats.rawMoves++;}
  }
  return DefWindowProcW(hwnd,msg,w,l);
 }
 case WM_MOUSEMOVE:case WM_NCMOUSEMOVE:stats.legacy++;age(stats.legacyMaxAge);break;
 case WM_ENTERSIZEMOVE:dragging=true;stats.drags++;break;
 case WM_EXITSIZEMOVE:dragging=false;break;
 case WM_TIMER:if(GetTickCount64()-began>120000)DestroyWindow(hwnd);else InvalidateRect(hwnd,nullptr,FALSE);return 0;
 case WM_PAINT:{
  PAINTSTRUCT paint;HDC dc=BeginPaint(hwnd,&paint);RECT rect;GetClientRect(hwnd,&rect);FillRect(dc,&rect,HBRUSH(COLOR_WINDOW+1));
  rect.left+=24;rect.top+=20;rect.right-=24;
  wchar_t text[1200];swprintf_s(text,L"Drag delay measurement - Partner is closed\n\nDrag this window by its title bar. Move upward, STOP your hand while holding the left button for one second, then release. Repeat three times.\n\nNo automatic input or global hook. Closes after 120 seconds.\n\nDrags: %llu   Raw moves: %llu\nMax raw message age: %llu ms\nMax mouse message age: %llu ms\nWindow moves after pointer stable >=50ms: %llu\nWindow moves after pointer stable >=100ms: %llu\n\nClose this window when finished.",stats.drags.load(),stats.rawMoves.load(),stats.rawMaxAge.load(),stats.legacyMaxAge.load(),stats.cursorStable50Moves.load(),stats.cursorStable100Moves.load());
  SetBkMode(dc,TRANSPARENT);DrawTextW(dc,text,-1,&rect,DT_LEFT|DT_WORDBREAK);EndPaint(hwnd,&paint);return 0;
 }
 case WM_DESTROY:running=false;SetEvent(finished);PostQuitMessage(0);return 0;
 }
 return DefWindowProcW(hwnd,msg,w,l);
}
int wmain(int argc,wchar_t**argv){
 if(argc!=2)return 64;
 SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
 finished=CreateEventW(nullptr,TRUE,FALSE,nullptr);
 WNDCLASSW wc{};wc.lpfnWndProc=windowProc;wc.hInstance=GetModuleHandleW(nullptr);wc.hCursor=LoadCursor(nullptr,IDC_ARROW);wc.lpszClassName=L"PartnerReadOnlyDragMeasure";RegisterClassW(&wc);
 target=CreateWindowExW(WS_EX_TOPMOST,wc.lpszClassName,L"Drag delay measurement - no automatic input",WS_OVERLAPPEDWINDOW|WS_VISIBLE,CW_USEDEFAULT,CW_USEDEFAULT,720,470,nullptr,nullptr,wc.hInstance,nullptr);
 if(!target)return 2;
 RAWINPUTDEVICE mouse{0x01,0x02,RIDEV_INPUTSINK,target};const bool rawOk=RegisterRawInputDevices(&mouse,1,sizeof(mouse))!=FALSE;
 began=GetTickCount64();SetTimer(target,1,500,nullptr);HANDLE observer=CreateThread(nullptr,0,observe,nullptr,0,nullptr);
 MSG msg;while(GetMessageW(&msg,nullptr,0,0)>0){TranslateMessage(&msg);DispatchMessageW(&msg);}
 running=false;SetEvent(finished);WaitForSingleObject(observer,1000);CloseHandle(observer);CloseHandle(finished);
 FILE* report=nullptr;if(_wfopen_s(&report,argv[1],L"wb")||!report)return 3;
 std::fprintf(report,"{\"durationMs\":%llu,\"rawRegistered\":%s,\"rawEvents\":%llu,\"rawMoves\":%llu,\"legacyMoves\":%llu,\"maxRawMessageAgeMs\":%llu,\"maxLegacyMessageAgeMs\":%llu,\"messagesOver100ms\":%llu,\"clockAnomalies\":%llu,\"drags\":%llu,\"polledWindowMoves\":%llu,\"polls\":%llu,\"maxPollGapMs\":%llu,\"windowMovesAfterCursorStable50ms\":%llu,\"windowMovesAfterCursorStable100ms\":%llu,\"maxTailAfterCursorStopMs\":%llu,\"maxTailDistancePixels\":%llu,\"noGlobalHook\":true,\"noInjectedInput\":true,\"rawCoordinatesStored\":false}\n",GetTickCount64()-began,rawOk?"true":"false",stats.raw.load(),stats.rawMoves.load(),stats.legacy.load(),stats.rawMaxAge.load(),stats.legacyMaxAge.load(),stats.ageOver100.load(),stats.clockAnomalies.load(),stats.drags.load(),stats.windowMoves.load(),stats.polls.load(),stats.maxPollGap.load(),stats.cursorStable50Moves.load(),stats.cursorStable100Moves.load(),stats.maxTailAfterStop.load(),stats.maxTailDistance.load());
 std::fclose(report);return 0;
}
