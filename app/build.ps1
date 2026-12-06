# Builds app\Crosstalk.exe with the C# compiler that ships with Windows and
# (unless -NoShortcuts) adds Crosstalk to the Start menu and the Desktop.
#   powershell -ExecutionPolicy Bypass -File "E:\le jew game\crosstalk\app\build.ps1"
param([switch]$NoShortcuts)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Test-Path (Join-Path $here 'crosstalk.ico'))) { & (Join-Path $here 'make-icon.ps1') }

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'C# compiler (.NET Framework 4) not found.' }

$exe = Join-Path $here 'Crosstalk.exe'
# A running copy locks the exe: ask it to quit first.
Get-Process Crosstalk -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object {
  Write-Host 'Crosstalk.exe is running; close it from the tray (Quit) and build again.'
  exit 1
}

& $csc /nologo /target:winexe /optimize+ "/out:$exe" "/win32icon:$(Join-Path $here 'crosstalk.ico')" `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll (Join-Path $here 'Crosstalk.cs')
if ($LASTEXITCODE -ne 0) { throw "Build failed ($LASTEXITCODE)" }
Write-Host "Built $exe"

if (-not $NoShortcuts) {
  $shell = New-Object -ComObject WScript.Shell
  $targets = @(
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Crosstalk.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Crosstalk.lnk')
  )
  foreach ($lnk in $targets) {
    $s = $shell.CreateShortcut($lnk)
    $s.TargetPath = $exe
    $s.WorkingDirectory = Split-Path -Parent $here
    $s.IconLocation = "$exe,0"
    $s.Description = 'Crosstalk: shared chat hub for your AI agents'
    $s.Save()
    Write-Host "Shortcut: $lnk"
  }
}
