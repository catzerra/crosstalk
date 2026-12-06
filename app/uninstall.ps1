# Removes the Crosstalk install this script lives in (Settings → Apps → Crosstalk → Uninstall runs it).
# Only touches this install: its folder, its shortcuts, and its "start with Windows" / uninstall entries.
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
$app = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $app
$exe = Join-Path $app 'Crosstalk.exe'

$answer = [System.Windows.Forms.MessageBox]::Show(
  "Remove Crosstalk from`n$root ?`n`nYes: remove it and keep your chats (the data folder stays, so reinstalling brings them back).`nNo: remove everything, including your chats, rooms and Playbook.`nCancel: keep Crosstalk.",
  'Uninstall Crosstalk', 'YesNoCancel', 'Question')
if ($answer -eq 'Cancel') { exit 1 }
$keepData = $answer -eq 'Yes'

# Stop this install's hub and tray app.
$port = 7777
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) { $m = Select-String -Path $envFile -Pattern '^\s*CROSSTALK_PORT\s*=\s*(\d+)' | Select-Object -First 1; if ($m) { $port = [int]$m.Matches[0].Groups[1].Value } }
try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/admin/shutdown" -ContentType 'application/json' -Body '{}' -TimeoutSec 4 | Out-Null } catch {}
Get-Process Crosstalk | Where-Object { $_.Path -eq $exe } | Stop-Process -Force
Start-Sleep -Milliseconds 800

# Shortcuts and registry entries that point at this install.
foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Programs')) 'Crosstalk.lnk'), (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Crosstalk.lnk'))) {
  if (Test-Path $lnk) { $t = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath; if ($t -eq $exe) { Remove-Item $lnk -Force } }
}
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$sha = [System.Security.Cryptography.SHA1]::Create()
$id = (($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.TrimEnd('\').ToLowerInvariant()))[0..3] | ForEach-Object { $_.ToString('x2') }) -join '')
Remove-ItemProperty $run -Name "Crosstalk-$id"
$v = (Get-ItemProperty $run -Name Crosstalk).Crosstalk
if ($v -and $v -like "*$exe*") { Remove-ItemProperty $run -Name Crosstalk }
$un = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Crosstalk'
if ((Get-ItemProperty $un).InstallLocation -eq $root) { Remove-Item $un -Recurse -Force }

# Files.
Get-ChildItem -LiteralPath $root -Force | Where-Object { -not ($keepData -and ($_.Name -in @('data', '.env', 'agents.json'))) } | Remove-Item -Recurse -Force
if (-not $keepData) { Remove-Item -LiteralPath $root -Recurse -Force }
[System.Windows.Forms.MessageBox]::Show($(if ($keepData) { "Crosstalk was removed. Your chats are still in $root\data." } else { 'Crosstalk was removed.' }), 'Uninstall Crosstalk') | Out-Null
