$ErrorActionPreference='Stop'
$taskCode=Get-Content -LiteralPath (Join-Path $PSScriptRoot '../src/main/resources/keys.ps1') -Raw -Encoding UTF8
$taskMatch=[regex]::Match($taskCode,'(?s)\$code = @"\r?\n(.*?)\r?\n"@')
if(-not $taskMatch.Success){throw 'C# block not found'}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition $taskMatch.Groups[1].Value -ReferencedAssemblies UIAutomationClient,UIAutomationTypes
'C# keyboard collector compile OK; Start/StartUia NOT called'
