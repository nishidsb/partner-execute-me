$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $PSScriptRoot
$taskVs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $taskVs) { throw 'MSVC x64 build tools are required' }
$taskVc = Join-Path $taskVs 'VC\Auxiliary\Build\vcvars64.bat'
$taskCpp = Join-Path $taskRoot 'src\main\resources\input-source-win.cpp'
$taskExe = Join-Path $taskRoot 'src\main\resources\input-source-win.exe'
$taskBuild = Join-Path $env:TEMP ('partner-input-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $taskBuild | Out-Null
$taskCmd = Join-Path $taskBuild 'build.cmd'
$taskBody = "@call `"$taskVc`" >nul`r`n@cl /nologo /std:c++17 /W4 /O2 /MT /EHsc /DUNICODE /D_UNICODE `"$taskCpp`" /Fo`"$taskBuild\input.obj`" /Fe`"$taskExe`" /link user32.lib /DYNAMICBASE /NXCOMPAT`r`n@exit /b %errorlevel%`r`n"
[IO.File]::WriteAllText($taskCmd,$taskBody,[Text.Encoding]::ASCII)
& cmd.exe /d /c $taskCmd
if ($LASTEXITCODE -ne 0) { throw 'native input helper build failed' }
Get-FileHash -LiteralPath $taskCpp,$taskExe -Algorithm SHA256 | Select-Object Path,Hash
