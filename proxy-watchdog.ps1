# DeepSeek proxy watchdog
# Checks whether 127.0.0.1:8787 is listening; if not, (re)starts deepseek-proxy.js.
# Registered as a Windows scheduled task: at logon + every 5 minutes.

$ErrorActionPreference = 'SilentlyContinue'

$workspace = 'C:\Users\13550\WorkBuddy\2026-12-07-11-42-29'
$proxy     = Join-Path $workspace 'deepseek-proxy.js'
$log       = Join-Path $workspace 'proxy-watchdog.log'

function Write-Log($msg) {
    try { Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) } catch {}
}

# Already running -> nothing to do.
$listener = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
if ($listener) { exit 0 }

# Locate node.exe: prefer newest WorkBuddy-bundled version, fall back to PATH.
$node = $null
$nodeRoot = 'C:\Users\13550\.workbuddy\binaries\node\versions'
if (Test-Path $nodeRoot) {
    $versions = Get-ChildItem -Path $nodeRoot -Directory | Sort-Object Name -Descending
    foreach ($v in $versions) {
        $candidate = Join-Path $v.FullName 'node.exe'
        if (Test-Path $candidate) { $node = $candidate; break }
    }
}
if (-not $node) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $node = $cmd.Source }
}

if (-not $node) { Write-Log 'ERROR: node.exe not found'; exit 1 }
if (-not (Test-Path $proxy)) { Write-Log 'ERROR: deepseek-proxy.js not found'; exit 1 }

try {
    Start-Process -FilePath $node -ArgumentList ('"' + $proxy + '"') -WindowStyle Hidden
    Write-Log ("restarted proxy using " + $node)
} catch {
    Write-Log ("ERROR: failed to start proxy: " + $_.Exception.Message)
    exit 1
}
