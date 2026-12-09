@echo off
pushd "%~dp0\..\.."
call "node_modules\.bin\electron.cmd" "tools\partner-npc-p3\interactive.cjs" --primary
set "P3_EXIT=%ERRORLEVEL%"
popd
exit /b %P3_EXIT%
