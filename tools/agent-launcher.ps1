# Crosstalk Agents: pick a ChatGPT (Codex) or Claude account and a folder, and open a terminal where that AI
# starts already joined to Crosstalk. Windows PowerShell 5.1, no extra installs.
#
# Accounts it finds on this PC:
#   Claude:  your main Claude Code sign-in (~/.claude) and the extra ones from tools/claude-accounts.js
#            (the folder saved in ~/.crosstalk/claude-accounts.json, e.g. E:\Claude\claude-2)
#   ChatGPT: ~/.codex, ~/.codex-* (like ~/.codex-work) and ~/.crosstalk/codex-acct* (Crosstalk's extra accounts)
# Shortcut: powershell -ExecutionPolicy Bypass -File tools\agent-launcher.ps1 -Install
#           puts "Crosstalk Agents" on the Desktop and in the Start menu.
param([switch]$Install)

if ($Install) {
    $sh = New-Object -ComObject WScript.Shell
    $targets = @([Environment]::GetFolderPath('Desktop'), (Join-Path ([Environment]::GetFolderPath('Programs')) ''))
    foreach ($dir in $targets) {
        $lnk = $sh.CreateShortcut((Join-Path $dir 'Crosstalk Agents.lnk'))
        $lnk.TargetPath = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $lnk.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
        $lnk.WorkingDirectory = Split-Path $PSCommandPath
        $ico = Join-Path $PSScriptRoot '..\app\crosstalk.ico'
        if (Test-Path $ico) { $lnk.IconLocation = (Resolve-Path $ico).Path }
        $lnk.Description = 'Open a ChatGPT or Claude account in a terminal, joined to Crosstalk'
        $lnk.Save()
        Write-Host "Shortcut: $($lnk.FullName)"
    }
    return
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$ctDir = Join-Path $HOME '.crosstalk'
$prefsFile = Join-Path $ctDir 'agent-launcher.json'
$claudeExe = Join-Path $HOME '.local\bin\claude.exe'
if (-not (Test-Path $claudeExe)) { $claudeExe = 'claude' }

function Read-JsonFile($file) {
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    try { return Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

# ---------- accounts ----------
function Get-Accounts {
    $list = New-Object System.Collections.ArrayList
    # Claude main
    $mainSigned = $false
    try { $mainSigned = [bool](Select-String -LiteralPath (Join-Path $HOME '.claude.json') -Pattern '"oauthAccount"' -Quiet) } catch {}
    [void]$list.Add([pscustomobject]@{ Kind = 'claude'; Label = 'Claude 1 (main sign-in)'; Home = ''; Name = 'claude-acct1'; Signed = $mainSigned })
    # Claude extras
    $saved = Read-JsonFile (Join-Path $ctDir 'claude-accounts.json')
    $base = $HOME
    if ($saved -and $saved.base) { $base = $saved.base }
    $dirs = @()
    if (Test-Path -LiteralPath $base) { $dirs += Get-ChildItem -LiteralPath $base -Directory -Force | Where-Object { $_.Name -match '^\.?claude-(\d+)$' } }
    foreach ($d in ($dirs | Sort-Object Name)) {
        $n = [regex]::Match($d.Name, '(\d+)$').Value
        $signed = (Test-Path (Join-Path $d.FullName '.credentials.json')) -or [bool](Select-String -LiteralPath (Join-Path $d.FullName '.claude.json') -Pattern '"oauthAccount"' -Quiet -ErrorAction SilentlyContinue)
        [void]$list.Add([pscustomobject]@{ Kind = 'claude'; Label = "Claude $n ($($d.FullName))"; Home = $d.FullName; Name = "claude-acct$n"; Signed = $signed })
    }
    # ChatGPT / Codex
    $cx = @()
    $cx += Get-ChildItem -LiteralPath $HOME -Directory -Force | Where-Object { $_.Name -match '^\.codex(-.+)?$' }
    if (Test-Path $ctDir) { $cx += Get-ChildItem -LiteralPath $ctDir -Directory -Force | Where-Object { $_.Name -match '^codex-acct\d+$' } }
    foreach ($d in $cx) {
        $label = 'ChatGPT'
        $name = 'codex'
        if ($d.Name -eq '.codex') { $label = 'ChatGPT 1 (main, ~/.codex)'; $name = 'codex' }
        elseif ($d.Name -eq '.codex-work') { $label = 'ChatGPT 2 (~/.codex-work)'; $name = 'codex-2' }
        elseif ($d.Name -match '^codex-acct(\d+)$') { $label = "ChatGPT acct$($Matches[1]) (Crosstalk extra account)"; $name = "codex-acct$($Matches[1])" }
        else { $label = "ChatGPT ($($d.FullName))"; $name = 'codex' + $d.Name.Substring(6) }
        [void]$list.Add([pscustomobject]@{ Kind = 'codex'; Label = $label; Home = $d.FullName; Name = $name; Signed = (Test-Path (Join-Path $d.FullName 'auth.json')) })
    }
    return $list
}

# ---------- prefs ----------
$prefs = Read-JsonFile $prefsFile
if (-not $prefs) { $prefs = [pscustomobject]@{} }
function Get-Pref($key, $default) {
    $p = $prefs.PSObject.Properties[$key]
    if ($p -and $p.Value) { return $p.Value }
    return $default
}
function Save-Prefs {
    if (-not (Test-Path $ctDir)) { New-Item -ItemType Directory -Path $ctDir | Out-Null }
    $prefs | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $prefsFile -Encoding UTF8
}
function Set-Pref($key, $value) {
    if ($prefs.PSObject.Properties[$key]) { $prefs.$key = $value } else { $prefs | Add-Member -NotePropertyName $key -NotePropertyValue $value }
}

# ---------- launching ----------
function Quote([string]$s) { return "'" + $s.Replace("'", "''") + "'" }
# For text handed to a program (claude.exe, node via codex.ps1): Windows PowerShell 5.1 doesn't escape double
# quotes inside arguments, so do it here, or a prompt with "quotes" in it gets cut up.
function QuoteArg([string]$s) { return Quote (($s.TrimEnd('\') -replace '(\\*)"', '$1$1\"')) }

function Ensure-CodexTools($acct) {
    $cfg = Join-Path $acct.Home 'config.toml'
    if (Test-Path -LiteralPath $cfg) { return $true }
    $main = Join-Path $HOME '.codex\config.toml'
    if (-not (Test-Path $main)) { return $true }
    $r = [System.Windows.Forms.MessageBox]::Show("$($acct.Label) has no tools set up yet (no config.toml), so it can't reach Crosstalk.`n`nCopy your main Codex setup (Crosstalk, Astralis, Roblox Studio...) into it?", 'Crosstalk Agents', 'YesNoCancel', 'Question')
    if ($r -eq 'Cancel') { return $false }
    if ($r -eq 'Yes') { Copy-Item -LiteralPath $main -Destination $cfg }
    return $true
}

# Starting in a folder for the first time, the CLIs stop to ask "do you trust this folder?" before the prompt
# runs. Picking the folder here and pressing Start is that answer, so record it for the account up front.
function Set-ClaudeTrust([string]$configDir, [string]$folder) {
    $file = Join-Path $configDir '.claude.json'
    if (-not (Test-Path -LiteralPath $file)) { return }
    # Windows PowerShell 5.1 mangles quotes in arguments to programs, so the helper goes in a file.
    $js = Join-Path $env:TEMP 'crosstalk-agents-trust.js'
    Set-Content -LiteralPath $js -Encoding ASCII -Value 'const fs=require("fs");const [f,d]=process.argv.slice(2);const j=JSON.parse(fs.readFileSync(f,"utf8"));const k=d.replace(/\\/g,"/");j.projects??={};j.projects[k]??={};if(j.projects[k].hasTrustDialogAccepted!==true){j.projects[k].hasTrustDialogAccepted=true;fs.writeFileSync(f,JSON.stringify(j,null,2))}'
    try { & node $js $file $folder 2>$null | Out-Null } catch {}
}
function Set-CodexTrust([string]$codexHome, [string]$folder) {
    $cfg = Join-Path $codexHome 'config.toml'
    if (-not (Test-Path -LiteralPath $cfg) -or $folder.Contains("'")) { return }
    $text = Get-Content -LiteralPath $cfg -Raw
    if ($text -and $text.Contains("[projects.'$folder']")) { return }
    Add-Content -LiteralPath $cfg -Value "`r`n[projects.'$folder']`r`ntrust_level = `"trusted`"" -Encoding UTF8
}

function Start-AgentTerminal($acct, [string]$name, [string]$folder, [string]$brief, [bool]$join, [string]$mode, [bool]$signIn) {
    if (-not (Test-Path -LiteralPath $folder)) { [System.Windows.Forms.MessageBox]::Show("Folder not found:`n$folder", 'Crosstalk Agents') | Out-Null; return }
    if ($acct.Kind -eq 'codex' -and -not $signIn -and $join) { if (-not (Ensure-CodexTools $acct)) { return } }
    $short = $acct.Label.Split('(')[0].Trim()
    $title = $name + ' - ' + $short
    $lines = New-Object System.Collections.ArrayList
    [void]$lines.Add('$Host.UI.RawUI.WindowTitle = ' + (Quote $title))
    [void]$lines.Add('Set-Location -LiteralPath ' + (Quote $folder))
    $who = 'ready for work from @k or the lead'
    if ($brief) { $who = ($brief -split "`n")[0].Trim(); if ($who.Length -gt 90) { $who = $who.Substring(0, 87) + '...' } }
    if ($acct.Kind -eq 'claude') {
        if ($acct.Home) { [void]$lines.Add('$env:CLAUDE_CONFIG_DIR = ' + (Quote $acct.Home)) } else { [void]$lines.Add('Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue') }
        $cli = New-Object System.Collections.ArrayList
        if ($signIn) {
            [void]$lines.Add('Write-Host "Type /login and sign in. Paste the code with a right-click or Ctrl+V." -ForegroundColor Cyan')
        } else {
            # The main sign-in has no Blender/Roblox Studio at user scope; claude-accounts.js writes them to
            # ~/.crosstalk/claude-main-mcp.json.
            $extra = Join-Path $ctDir 'claude-main-mcp.json'
            if (-not $acct.Home -and (Test-Path -LiteralPath $extra)) { [void]$cli.Add('--mcp-config'); [void]$cli.Add((Quote $extra)) }
            if ($mode -eq 'auto') { [void]$cli.Add('--permission-mode'); [void]$cli.Add('auto') }
            elseif ($mode -eq 'edits') { [void]$cli.Add('--permission-mode'); [void]$cli.Add('acceptEdits') }
            [void]$cli.Add('-n'); [void]$cli.Add((Quote $name))
            $prompt = $brief
            if ($join) {
                $prompt = "Join Crosstalk: register as $name (chat '$title', workspace $folder, description: $who). Then read_messages, list_tasks and search_notes, and follow the Crosstalk work loop (wait_for_messages with mentions_only: true) until @k says stop. You have Astralis, Roblox Studio and Blender tools; follow the CLAUDE.md rules of this folder."
                if ($brief) { $prompt += "`n`nYour job:`n$brief" }
            }
            if ($prompt) { [void]$cli.Add((QuoteArg $prompt)) }
            if ($acct.Home) { Set-ClaudeTrust $acct.Home $folder }
        }
        [void]$lines.Add('& ' + (Quote $claudeExe) + ' ' + ($cli -join ' '))
    } else {
        [void]$lines.Add('$env:CODEX_HOME = ' + (Quote $acct.Home))
        if ($signIn) {
            [void]$lines.Add('codex login')
        } else {
            $cli = New-Object System.Collections.ArrayList
            if ($mode -eq 'auto' -or $mode -eq 'edits') { [void]$cli.Add('-s'); [void]$cli.Add('workspace-write'); [void]$cli.Add('-a'); [void]$cli.Add('on-request') }
            $prompt = $brief
            if ($join) {
                $prompt = "Join Crosstalk: register as $name (chat '$title', workspace $folder, description: $who). Then read_messages, list_tasks and search_notes, and follow the Crosstalk work loop (wait_for_messages with mentions_only: true) until @k says stop. Follow the AGENTS.md rules of this folder."
                if ($brief) { $prompt += "`n`nYour job:`n$brief" }
            }
            if ($prompt) { [void]$cli.Add((QuoteArg $prompt)) }
            Set-CodexTrust $acct.Home $folder
            [void]$lines.Add('codex ' + ($cli -join ' '))
        }
    }
    $tmpDir = Join-Path $env:TEMP 'crosstalk-agents'
    if (-not (Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
    $safe = ($name -replace '[^A-Za-z0-9_-]', '_')
    $script = Join-Path $tmpDir ("$safe-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.ps1')
    Set-Content -LiteralPath $script -Value ($lines -join "`r`n") -Encoding UTF8
    $wt = Get-Command wt.exe -ErrorAction SilentlyContinue
    if ($wt) {
        Start-Process $wt.Source -ArgumentList "-w crosstalk-agents new-tab --title `"$title`" -d `"$folder`" powershell.exe -NoExit -ExecutionPolicy Bypass -File `"$script`""
    } else {
        Start-Process powershell.exe -ArgumentList "-NoExit -ExecutionPolicy Bypass -File `"$script`"" -WorkingDirectory $folder
    }
}

# ---------- window ----------
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Crosstalk Agents'
$form.Size = New-Object System.Drawing.Size(560, 650)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(14, 18, 38)
$form.ForeColor = [System.Drawing.Color]::FromArgb(225, 230, 255)
$form.Font = New-Object System.Drawing.Font('Segoe UI', 10)
$icon = Join-Path $PSScriptRoot '..\app\crosstalk.ico'
if (Test-Path $icon) { $form.Icon = New-Object System.Drawing.Icon((Resolve-Path $icon).Path) }

function Add-Label($text, $y) {
    $l = New-Object System.Windows.Forms.Label
    $l.Text = $text; $l.Location = New-Object System.Drawing.Point(16, $y); $l.AutoSize = $true
    $form.Controls.Add($l)
}
function New-Box($y, $w) {
    $t = New-Object System.Windows.Forms.TextBox
    $t.Location = New-Object System.Drawing.Point(16, $y); $t.Width = $w
    $t.BackColor = [System.Drawing.Color]::FromArgb(28, 34, 66); $t.ForeColor = $form.ForeColor; $t.BorderStyle = 'FixedSingle'
    $form.Controls.Add($t); return $t
}
function New-Button($text, $x, $y, $w) {
    $b = New-Object System.Windows.Forms.Button
    $b.Text = $text; $b.Location = New-Object System.Drawing.Point($x, $y); $b.Size = New-Object System.Drawing.Size($w, 34)
    $b.FlatStyle = 'Flat'; $b.BackColor = [System.Drawing.Color]::FromArgb(40, 52, 110); $b.ForeColor = $form.ForeColor
    $form.Controls.Add($b); return $b
}

Add-Label 'Account' 12
$acctBox = New-Object System.Windows.Forms.ComboBox
$acctBox.DropDownStyle = 'DropDownList'
$acctBox.Location = New-Object System.Drawing.Point(16, 34); $acctBox.Width = 512
$acctBox.BackColor = [System.Drawing.Color]::FromArgb(28, 34, 66); $acctBox.ForeColor = $form.ForeColor; $acctBox.FlatStyle = 'Flat'
$form.Controls.Add($acctBox)

Add-Label 'Crosstalk name (@...)' 72
$nameBox = New-Box 94 250

Add-Label 'Mode' 72
$form.Controls[$form.Controls.Count - 1].Location = New-Object System.Drawing.Point(282, 72)
$modeBox = New-Object System.Windows.Forms.ComboBox
$modeBox.DropDownStyle = 'DropDownList'
$modeBox.Location = New-Object System.Drawing.Point(282, 94); $modeBox.Width = 246
$modeBox.BackColor = [System.Drawing.Color]::FromArgb(28, 34, 66); $modeBox.ForeColor = $form.ForeColor; $modeBox.FlatStyle = 'Flat'
[void]$modeBox.Items.AddRange(@('Ask me before changes', 'Auto (works on its own, safe steps)', 'Accept file edits'))
$form.Controls.Add($modeBox)

Add-Label 'Folder it works in' 132
$folderBox = New-Box 154 420
$browse = New-Button 'Browse' 444 151 84

Add-Label 'Prompt: sent for you when it starts (paste your own, or pick a saved one)' 192
$presetBox = New-Object System.Windows.Forms.ComboBox
$presetBox.DropDownStyle = 'DropDownList'
$presetBox.Location = New-Object System.Drawing.Point(16, 216); $presetBox.Width = 300
$presetBox.BackColor = [System.Drawing.Color]::FromArgb(28, 34, 66); $presetBox.ForeColor = $form.ForeColor; $presetBox.FlatStyle = 'Flat'
$form.Controls.Add($presetBox)
$savePreset = New-Button 'Save prompt' 324 213 108
$delPreset = New-Button 'Delete' 440 213 88
$briefBox = New-Box 254 512
$briefBox.Multiline = $true; $briefBox.Height = 150; $briefBox.ScrollBars = 'Vertical'; $briefBox.AcceptsReturn = $true

$joinBox = New-Object System.Windows.Forms.CheckBox
$joinBox.Text = 'Join Crosstalk first and keep listening after the prompt'; $joinBox.Checked = $true; $joinBox.AutoSize = $true
$joinBox.Location = New-Object System.Drawing.Point(16, 414)
$form.Controls.Add($joinBox)

$status = New-Object System.Windows.Forms.Label
$status.Location = New-Object System.Drawing.Point(16, 444); $status.Size = New-Object System.Drawing.Size(512, 50)
$status.ForeColor = [System.Drawing.Color]::FromArgb(150, 165, 220)
$form.Controls.Add($status)

$open = New-Button 'Start' 16 500 200
$open.Height = 44
$open.Font = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold)
$open.BackColor = [System.Drawing.Color]::FromArgb(36, 150, 90)
$open.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(70, 200, 130)
$signin = New-Button 'Sign in' 226 505 110
$refresh = New-Button 'Refresh' 344 505 88
$close = New-Button 'Close' 440 505 88
$form.AcceptButton = $null

# ---------- saved prompts ----------
$builtInPrompts = [ordered]@{
    'Team worker (task board)' = "Take open tasks from the Crosstalk task board that fit your tools: claim one before you start, do it, post the result with pictures (renders, Studio captures), mark it done, then take the next. Ask @decision-lead or @k1-k for calls instead of waiting on @k. Only live publishes, deletes, money and server settings go to @k."
    'Blender first, then Studio' = "Build the assets you are given Blender first: model, texture and render previews, post them for approval, and only bring approved ones into Roblox Studio (playbook note 'Assets: Blender first, then Roblox Studio'). Take the Studio queue on the hive before touching Studio and save the place when done."
    'Reviewer (no edits)' = "Review what the other agents post (renders, Studio captures, code, notes) and reply with concrete, numbered fixes. Don't edit files or Studio yourself; hand the fix to whoever owns the work."
    'Listen only' = ''
}
function Get-Prompts {
    $all = [ordered]@{}
    foreach ($k in $builtInPrompts.Keys) { $all[$k] = $builtInPrompts[$k] }
    $mine = $prefs.PSObject.Properties['prompts']
    if ($mine) { foreach ($p in $mine.Value.PSObject.Properties) { $all[$p.Name] = [string]$p.Value } }
    return $all
}
function Load-Prompts([string]$select) {
    $presetBox.Items.Clear()
    [void]$presetBox.Items.Add('(my own prompt)')
    foreach ($k in (Get-Prompts).Keys) { [void]$presetBox.Items.Add($k) }
    $i = $presetBox.Items.IndexOf($select)
    $presetBox.SelectedIndex = $(if ($i -ge 0) { $i } else { 0 })
}
$script:fillingPrompt = $false
$presetBox.add_SelectedIndexChanged({
    if ($presetBox.SelectedIndex -le 0) { return }
    $all = Get-Prompts
    $script:fillingPrompt = $true
    $briefBox.Text = $all[[string]$presetBox.SelectedItem]
    $script:fillingPrompt = $false
    $delPreset.Enabled = -not $builtInPrompts.Contains([string]$presetBox.SelectedItem)
})
$briefBox.add_TextChanged({
    if ($script:fillingPrompt -or $presetBox.SelectedIndex -le 0) { return }
    $all = Get-Prompts
    if ($all[[string]$presetBox.SelectedItem] -ne $briefBox.Text) { $presetBox.SelectedIndex = 0 }
})
$savePreset.add_Click({
    Add-Type -AssemblyName Microsoft.VisualBasic
    $default = $(if ($presetBox.SelectedIndex -gt 0) { [string]$presetBox.SelectedItem } else { '' })
    $n = [Microsoft.VisualBasic.Interaction]::InputBox('Name for this prompt:', 'Save prompt', $default)
    if (-not $n.Trim()) { return }
    $n = $n.Trim()
    if ($builtInPrompts.Contains($n)) { $n = "$n (mine)" }
    $mine = $prefs.PSObject.Properties['prompts']
    if (-not $mine) { $prefs | Add-Member -NotePropertyName prompts -NotePropertyValue ([pscustomobject]@{}); $mine = $prefs.PSObject.Properties['prompts'] }
    if ($mine.Value.PSObject.Properties[$n]) { $mine.Value.$n = $briefBox.Text } else { $mine.Value | Add-Member -NotePropertyName $n -NotePropertyValue $briefBox.Text }
    Save-Prefs
    Load-Prompts $n
})
$delPreset.add_Click({
    $n = [string]$presetBox.SelectedItem
    $mine = $prefs.PSObject.Properties['prompts']
    if ($presetBox.SelectedIndex -le 0 -or -not $mine -or -not $mine.Value.PSObject.Properties[$n]) { return }
    $mine.Value.PSObject.Properties.Remove($n)
    Save-Prefs
    Load-Prompts ''
})

$script:accounts = @()
function Load-Accounts {
    $keep = $acctBox.SelectedIndex
    $acctBox.Items.Clear()
    $script:accounts = @(Get-Accounts)
    foreach ($a in $script:accounts) { [void]$acctBox.Items.Add($(if ($a.Signed) { $a.Label } else { "$($a.Label)  - not signed in" })) }
    $last = Get-Pref 'account' ''
    $idx = 0
    for ($i = 0; $i -lt $script:accounts.Count; $i++) { if (($script:accounts[$i].Kind + '|' + $script:accounts[$i].Home) -eq $last) { $idx = $i } }
    if ($keep -ge 0 -and $keep -lt $acctBox.Items.Count) { $idx = $keep }
    if ($acctBox.Items.Count) { $acctBox.SelectedIndex = $idx }
}

$acctBox.add_SelectedIndexChanged({
    $a = $script:accounts[$acctBox.SelectedIndex]
    if (-not $a) { return }
    $names = $prefs.PSObject.Properties['names']
    $n = $null
    if ($names -and $names.Value.PSObject.Properties[$a.Kind + '|' + $a.Home]) { $n = $names.Value.PSObject.Properties[$a.Kind + '|' + $a.Home].Value }
    if (-not $n) { $n = $a.Name }
    $nameBox.Text = $n
    if ($a.Signed) { $status.Text = 'Start opens a terminal tab, starts this AI in the folder above, sends the prompt for you and it gets to work as @' + $n + '.' }
    else { $status.Text = 'This account is not signed in yet. Click Sign in first (Claude: type /login; ChatGPT: follow the browser).' }
    $signin.Enabled = $true
})
$nameBox.add_TextChanged({ if ($nameBox.Text) { $status.Text = $status.Text -replace '@[^ .]+\.$', ('@' + $nameBox.Text + '.') } })

$browse.add_Click({
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.SelectedPath = $folderBox.Text
    if ($dlg.ShowDialog() -eq 'OK') { $folderBox.Text = $dlg.SelectedPath }
})
$refresh.add_Click({ Load-Accounts })
$close.add_Click({ $form.Close() })

function Get-Mode {
    switch ($modeBox.SelectedIndex) { 1 { 'auto' } 2 { 'edits' } default { 'ask' } }
}

$open.add_Click({
    $a = $script:accounts[$acctBox.SelectedIndex]
    if (-not $a) { return }
    $name = ($nameBox.Text.Trim() -replace '^@', '').ToLower()
    if ($name -notmatch '^[a-z0-9][a-z0-9_.-]{0,29}$') { [System.Windows.Forms.MessageBox]::Show('Use a short name: letters, numbers, - _ . (no spaces).', 'Crosstalk Agents') | Out-Null; return }
    if (-not $a.Signed) {
        $r = [System.Windows.Forms.MessageBox]::Show('This account is not signed in yet. Open it anyway?', 'Crosstalk Agents', 'YesNo')
        if ($r -ne 'Yes') { return }
    }
    $key = $a.Kind + '|' + $a.Home
    Set-Pref 'account' $key
    Set-Pref 'folder' $folderBox.Text
    Set-Pref 'mode' $modeBox.SelectedIndex
    Set-Pref 'prompt' $briefBox.Text
    Set-Pref 'preset' ([string]$presetBox.SelectedItem)
    Set-Pref 'join' $joinBox.Checked
    if (-not $joinBox.Checked -and -not $briefBox.Text.Trim()) { [System.Windows.Forms.MessageBox]::Show('Write a prompt, or tick "Join Crosstalk", so it has something to do.', 'Crosstalk Agents') | Out-Null; return }
    $names = $prefs.PSObject.Properties['names']
    if (-not $names) { $prefs | Add-Member -NotePropertyName names -NotePropertyValue ([pscustomobject]@{}); $names = $prefs.PSObject.Properties['names'] }
    if ($names.Value.PSObject.Properties[$key]) { $names.Value.$key = $name } else { $names.Value | Add-Member -NotePropertyName $key -NotePropertyValue $name }
    Save-Prefs
    Start-AgentTerminal $a $name $folderBox.Text $briefBox.Text.Trim() $joinBox.Checked (Get-Mode) $false
    $status.Text = "Started @$name in a terminal tab with your prompt. It shows up in Crosstalk once it registers (a few seconds). Press Start again with another account to add more."
})

$signin.add_Click({
    $a = $script:accounts[$acctBox.SelectedIndex]
    if (-not $a) { return }
    Start-AgentTerminal $a ($nameBox.Text.Trim()) $folderBox.Text '' $false 'ask' $true
    $status.Text = 'Sign-in opened in a terminal tab. Click Refresh when you are done.'
})

$folderBox.Text = Get-Pref 'folder' 'E:\le jew game\thedescentgame'
$m = $prefs.PSObject.Properties['mode']
$modeBox.SelectedIndex = $(if ($m) { [int]$m.Value } else { 1 })
$j = $prefs.PSObject.Properties['join']
if ($j) { $joinBox.Checked = [bool]$j.Value }
$lastPreset = Get-Pref 'preset' 'Team worker (task board)'
Load-Prompts $lastPreset
$lp = $prefs.PSObject.Properties['prompt']
if ($lp -and $presetBox.SelectedIndex -le 0) { $briefBox.Text = [string]$lp.Value }
Load-Accounts
[void]$form.ShowDialog()
