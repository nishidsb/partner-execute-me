// Read-only DWM timing. No windows, hooks, screen capture, input or settings.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dwmapi.h>
#include <cstdio>
int main(){
 DWM_TIMING_INFO first{},last{};first.cbSize=sizeof(first);
 HRESULT hr=DwmGetCompositionTimingInfo(nullptr,&first);
 if(FAILED(hr)){std::printf("{\"error\":%ld}\n",hr);return 1;}
 const auto begin=GetTickCount64();unsigned samples=0,failures=0;
 ULONGLONG missed=0,dropped=0;unsigned maxOutstanding=0;
 while(GetTickCount64()-begin<15000){
  last={};last.cbSize=sizeof(last);hr=DwmGetCompositionTimingInfo(nullptr,&last);
  if(SUCCEEDED(hr)){samples++;missed+=last.cFramesMissed;dropped+=last.cFramesDropped;if(last.cFramesOutstanding>maxOutstanding)maxOutstanding=last.cFramesOutstanding;}
  else failures++;
  Sleep(16);
 }
 const auto elapsed=GetTickCount64()-begin;
 std::printf("{\"durationMs\":%llu,\"samples\":%u,\"failures\":%u,\"refreshHz\":%.3f,\"compositionHz\":%.3f,\"composedFramesDelta\":%llu,\"lateFramesDelta\":%llu,\"missedFramesReported\":%llu,\"droppedFramesReported\":%llu,\"maxOutstanding\":%u,\"noHooksOrInput\":true}\n",elapsed,samples,failures,double(last.rateRefresh.uiNumerator)/last.rateRefresh.uiDenominator,double(last.rateCompose.uiNumerator)/last.rateCompose.uiDenominator,last.cFrame-first.cFrame,last.cFramesLate-first.cFramesLate,missed,dropped,maxOutstanding);
}
